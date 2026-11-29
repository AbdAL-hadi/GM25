// Guarded native integration check. Only this operator-owned disposable schema is allowed.
import "reflect-metadata";
import fs from "node:fs";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DataSource } from "typeorm";
import { NestFactory } from "@nestjs/core";
import { loadEnvironment } from "../.tmp/email-code-build/config/environment.js";
import { databaseOptions } from "../.tmp/email-code-build/database/options.js";
import { AppModule } from "../.tmp/email-code-build/app.module.js";
import { configureHttp } from "../.tmp/email-code-build/http/configure-http.js";
import { MailService } from "../.tmp/email-code-build/auth/mail.service.js";
import { AuthService } from "../.tmp/email-code-build/auth/auth.service.js";
import { AuthUser } from "../.tmp/email-code-build/auth/auth.entities.js";
import { AuthRateLimit } from "../.tmp/email-code-build/auth/rate-limit.js";
import { EmailCodeChallenge } from "../.tmp/email-code-build/auth/email-code.entities.js";
import { emailCodeSourceDigest } from "./email-code-source-digest.mjs";
import { checkEmailCodeAdmin } from "./check-email-code-admin.mjs";
process.env.EMAIL_CODE_HMAC_KEY = randomBytes(32).toString("base64");
process.env.MFA_ENCRYPTION_KEY = randomBytes(32).toString("base64");
process.env.MAIL_MODE = "capture";
process.env.APP_URL = "http://127.0.0.1:8444";
process.env.CORS_ORIGINS = process.env.APP_URL;
const front = process.env.APP_URL,
  password = "Disposable password 2026",
  profile = { name: "Code test", kind: "individual", country: "PS" };
let source,
  app,
  stage = "guard",
  counter = 0;
const checked = [],
  messages = [];
function phase(name) {
  stage = name;
  fs.writeFileSync(".tmp/email-code-progress.json", JSON.stringify({ stage }));
}
try {
  await checkEmailCodeAdmin();
  const env = loadEnvironment();
  assert.equal(env.nodeEnv, "test");
  assert.match(env.dbDatabase, /^voic_test_[a-f0-9]{16}$/);
  assert.equal(env.dbDatabase, env.dbUsername);
  assert.equal(process.env.CONFIRM_DISPOSABLE_DATABASE, "yes");
  source = new DataSource(databaseOptions(env));
  await source.initialize();
  const names = (
    await source.query(
      "SELECT table_name name FROM information_schema.tables WHERE table_schema=DATABASE()",
    )
  ).map((r) => r.name);
  // A corrected rerun may use the same operator-owned schema; it never adopts unknown tables.
  const owned = source.entityMetadatas
    .map((m) => m.tableName)
    .concat(
      "voic_migrations",
      "operational_rate_limits",
      "staff_administration_lock",
      "content_write_lock",
    );
  assert.ok(names.every((n) => owned.includes(n)));
  if (names.length) {
    await source.query("SET FOREIGN_KEY_CHECKS=0");
    try {
      for (const n of names) {
        assert.match(n, /^[a-z_]+$/);
        await source.query(`DROP TABLE \`${n}\``);
      }
    } finally {
      await source.query("SET FOREIGN_KEY_CHECKS=1");
    }
  }
  phase("additive migration and legacy link retirement");
  // Apply the existing baseline, preserve a real account and outstanding historical token,
  // then apply only the additive OTP migration.
  const last = source.migrations.pop();
  assert.equal(last.name, "EmailCodes1795942800000");
  assert.equal((await source.runMigrations()).length, 7);
  const preserved = "00000000-0000-4000-8000-000000000001";
  await source.query(
    "INSERT INTO auth_users(id,email,passwordHash,role,kind,name,country,securityVersion,createdAt,staffRevision) VALUES(?,?,?,'customer','individual','Preserved','PS',0,UTC_TIMESTAMP(),0)",
    [preserved, "preserved@example.test", "retained"],
  );
  await source.query(
    "INSERT INTO auth_action_tokens(tokenHash,userId,purpose,expiresAt,consumedAt) VALUES(?,?,'verify',DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 DAY),NULL)",
    ["a".repeat(64), preserved],
  );
  const before = await source.query("SELECT * FROM auth_users");
  source.migrations.push(last);
  assert.equal((await source.runMigrations()).length, 1);
  assert.deepEqual(await source.query("SELECT * FROM auth_users"), before);
  assert.ok((await source.query("SELECT consumedAt FROM auth_action_tokens"))[0].consumedAt);
  assert.equal((await source.runMigrations()).length, 0);
  checked.push(stage);
  app = await NestFactory.create(AppModule, {
    bodyParser: false,
    logger: false,
    abortOnError: false,
  });
  configureHttp(app, env);
  await app.listen(0, "127.0.0.1");
  const base = (await app.getUrl()) + "/api/v1";
  const mail = app.get(MailService),
    rates = app.get(AuthRateLimit);
  const mock = async (email, purpose, code, lang) => {
    messages.push({ email, purpose, code, lang });
  };
  mail.sendCode = mock;
  function client() {
    return {
      cookies: new Map(),
      csrf: "",
      async call(route, body, expected = body === undefined ? 200 : 201, extra = {}) {
        const response = await fetch(base + route, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            Origin: front,
            Cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "),
            ...(body === undefined
              ? {}
              : { "Content-Type": "application/json", "X-CSRF-Token": this.csrf }),
            ...extra,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        for (const c of response.headers.getSetCookie()) {
          const [k, v] = c.split(";")[0].split("=");
          if (v) this.cookies.set(k, v);
          else this.cookies.delete(k);
        }
        const data = await response.json();
        assert.equal(response.status, expected, `HTTP status at ${stage}`);
        if (data.csrfToken) this.csrf = data.csrfToken;
        return data;
      },
    };
  }
  const newClient = async () => {
    const c = client();
    await c.call("/auth/session");
    return c;
  };
  const data = (challenge) => ({
    challengeId: challenge.challengeId,
    code: messages.findLast((m) => m.email === challenge.email && m.purpose === challenge.purpose)
      ?.code,
  });
  async function register(c) {
    const email = `code-${++counter}@example.test`;
    const result = await c.call("/auth/register", {
      ...profile,
      email,
      password,
      lang: "ar",
      returnTo: "/inquiries/new?products=ghazal",
    });
    return { ...result, email };
  }
  async function cool(c) {
    await source.query(
      "UPDATE auth_email_code_limits SET nextSendAt=DATE_SUB(UTC_TIMESTAMP(3),INTERVAL 1 SECOND) WHERE bucket=(SELECT bucket FROM auth_email_codes WHERE id=?)",
      [c.challengeId],
    );
  }
  function resetIp() {
    rates.entries.clear();
  }
  phase(
    "CSRF session binding numeric normalization correct use replay purpose and account isolation",
  );
  const a = await newClient(),
    b = await newClient();
  let c = await register(a);
  assert.equal(c.recipient, "c***@e***.test");
  assert.ok(
    !/code|verifier|authorization|token/i.test(
      JSON.stringify(Object.keys(c).filter((k) => k !== "email")),
    ),
  );
  assert.equal(Date.parse(c.expiresAt) - Date.now() > 590000, true);
  await b.call("/auth/email-code/status", { challengeId: c.challengeId }, 400);
  await a.call("/auth/verification/confirm", data(c), 403, { "X-CSRF-Token": "" });
  await a.call("/auth/verification/confirm", { token: "a".repeat(64) }, 400);
  await a.call("/auth/password/code", data(c), 400);
  const other = await register(b);
  await a.call(
    "/auth/verification/confirm",
    {
      challengeId: c.challengeId,
      code: data(other).code === data(c).code ? "not-code" : data(other).code,
    },
    400,
  );
  const normalized = data(c).code.replace(/[0-9]/g, (d) => String.fromCharCode(0x660 + Number(d)));
  await a.call("/auth/verification/confirm", { challengeId: c.challengeId, code: normalized });
  assert.equal((await a.call("/auth/verification/confirm", data(c), 400)).code, "EMAIL_CODE_USED");
  assert.ok(
    (await source.getRepository(AuthUser).findOneByOrFail({ email: c.email })).emailVerifiedAt,
  );
  const stored = (
    await source.query("SELECT verifier FROM auth_email_codes WHERE id=?", [c.challengeId])
  )[0].verifier;
  assert.match(stored, /^[a-f0-9]{64}$/);
  assert.notEqual(stored, data(c).code);
  checked.push(stage);
  phase("expiry cooldown replacement and cumulative limits");
  resetIp();
  const x = await newClient();
  c = await register(x);
  assert.equal(
    (await x.call("/auth/email-code/resend", { challengeId: c.challengeId }, 429)).code,
    "EMAIL_CODE_COOLDOWN",
  );
  await source
    .getRepository(EmailCodeChallenge)
    .update({ id: c.challengeId }, { expiresAt: new Date(Date.now() - 1) });
  assert.equal(
    (await x.call("/auth/verification/confirm", data(c), 400)).code,
    "EMAIL_CODE_EXPIRED",
  );
  await cool(c);
  const next = {
    ...(await x.call("/auth/email-code/resend", { challengeId: c.challengeId })),
    email: c.email,
  };
  await x.call("/auth/verification/confirm", data(c), 400);
  assert.equal(
    (await source.getRepository(EmailCodeChallenge).findOneByOrFail({ id: c.challengeId })).state,
    "superseded",
  );
  await cool(next);
  await x.call("/auth/email-code/resend", { challengeId: next.challengeId });
  await cool(next);
  await x.call("/auth/email-code/resend", { challengeId: next.challengeId }, 429);
  checked.push(stage);
  phase("atomic five failures and resend cannot reset account budget");
  resetIp();
  const f = await newClient();
  c = await register(f);
  const wrong = data(c).code === "00000000" ? "11111111" : "00000000";
  for (let i = 0; i < 2; i++)
    await f.call("/auth/verification/confirm", { challengeId: c.challengeId, code: wrong }, 400);
  await cool(c);
  const replacement = {
    ...(await f.call("/auth/email-code/resend", { challengeId: c.challengeId })),
    email: c.email,
  };
  const wrong2 = data(replacement).code === "00000000" ? "11111111" : "00000000";
  await Promise.all(
    Array.from({ length: 8 }, () =>
      f.call(
        "/auth/verification/confirm",
        { challengeId: replacement.challengeId, code: wrong2 },
        400,
      ),
    ),
  );
  const failures = await source.query(
    "SELECT failures FROM auth_email_code_limits WHERE bucket=(SELECT bucket FROM auth_email_codes WHERE id=?)",
    [replacement.challengeId],
  );
  assert.equal(failures[0].failures, 5);
  assert.equal(
    (
      await source
        .getRepository(EmailCodeChallenge)
        .findOneByOrFail({ id: replacement.challengeId })
    ).failures,
    3,
  );
  await f.call("/auth/verification/confirm", data(replacement), 400);
  await cool(replacement);
  await f.call("/auth/email-code/resend", { challengeId: replacement.challengeId }, 429);
  const single = await newClient(),
    singleChallenge = await register(single);
  const singleWrong = data(singleChallenge).code === "00000000" ? "11111111" : "00000000";
  await Promise.all(
    Array.from({ length: 10 }, () =>
      single.call(
        "/auth/verification/confirm",
        { challengeId: singleChallenge.challengeId, code: singleWrong },
        400,
      ),
    ),
  );
  assert.equal(
    (
      await source
        .getRepository(EmailCodeChallenge)
        .findOneByOrFail({ id: singleChallenge.challengeId })
    ).failures,
    5,
  );
  checked.push(stage);
  phase("concurrent single redemption");
  resetIp();
  const race = await newClient();
  c = await register(race);
  const statuses = await Promise.all(
    [0, 1].map(async () => {
      const r = await fetch(base + "/auth/verification/confirm", {
        method: "POST",
        headers: {
          Origin: front,
          Cookie: [...race.cookies].map(([k, v]) => `${k}=${v}`).join("; "),
          "Content-Type": "application/json",
          "X-CSRF-Token": race.csrf,
        },
        body: JSON.stringify(data(c)),
      });
      return r.status;
    }),
  );
  assert.deepEqual(statuses.sort(), [201, 400]);
  checked.push(stage);
  phase("SMTP failure preserves previous code; late delivery cannot activate older generation");
  resetIp();
  const d = await newClient();
  c = await register(d);
  await cool(c);
  mail.sendCode = async () => {
    throw Error("mock delivery failure");
  };
  const failed = await d.call("/auth/email-code/resend", { challengeId: c.challengeId });
  assert.equal(
    (await source.getRepository(EmailCodeChallenge).findOneByOrFail({ id: failed.challengeId }))
      .state,
    "failed",
  );
  assert.equal(
    (await source.getRepository(EmailCodeChallenge).findOneByOrFail({ id: c.challengeId })).state,
    "active",
  );
  await d.call("/auth/verification/confirm", data(c));
  mail.sendCode = mock;
  const late = await newClient();
  c = await register(late);
  await cool(c);
  let release, entered;
  const waiting = new Promise((r) => (entered = r));
  mail.sendCode = async (...args) => {
    await mock(...args);
    entered();
    await new Promise((r) => (release = r));
  };
  const pending = late.call("/auth/email-code/resend", { challengeId: c.challengeId });
  await waiting;
  await cool(c);
  mail.sendCode = mock;
  const latest = await late.call("/auth/email-code/resend", { challengeId: c.challengeId });
  release();
  const older = await pending;
  assert.equal(
    (await source.getRepository(EmailCodeChallenge).findOneByOrFail({ id: older.challengeId }))
      .state,
    "failed",
  );
  assert.equal(
    (await source.getRepository(EmailCodeChallenge).findOneByOrFail({ id: latest.challengeId }))
      .state,
    "active",
  );
  checked.push(stage);
  phase("reset authorization scope expiry replay sessions policy and no automatic sign in");
  resetIp();
  const r = await newClient();
  c = await register(r);
  await r.call("/auth/verification/confirm", data(c));
  const signed = await newClient();
  await signed.call("/auth/login", { email: c.email, password });
  const crossAccount = {
    ...(await signed.call("/auth/password/forgot", { email: other.email, lang: "en" })),
    email: other.email,
  };
  assert.equal(
    (await signed.call("/auth/password/code", data(crossAccount), 400)).code,
    "EMAIL_CODE_INVALID",
  );
  app.get(AuthService).requireVerified({
    auth: { user: await source.getRepository(AuthUser).findOneByOrFail({ email: c.email }) },
  });
  assert.throws(() =>
    app
      .get(AuthService)
      .requireVerified({ auth: { user: { role: "customer", emailVerifiedAt: null } } }),
  );
  const recovery = {
    ...(await r.call("/auth/password/forgot", {
      email: c.email,
      lang: "en",
      returnTo: "/account",
    })),
    email: c.email,
  };
  const unknown = await r.call("/auth/password/forgot", {
    email: "unknown@example.test",
    lang: "en",
    returnTo: "/account",
  });
  assert.deepEqual(
    Object.keys(recovery).filter((k) => k !== "email"),
    Object.keys(unknown),
  );
  await r.call("/auth/password/reset", { password: "New disposable password 2026" }, 400);
  await r.call("/auth/verification/confirm", data(recovery), 400);
  const authorized = await r.call("/auth/password/code", data(recovery));
  assert.deepEqual(authorized, { ok: true, expiresIn: 300 });
  assert.ok(r.cookies.has("voic_reset"));
  await r.call("/auth/password/code", data(recovery), 400);
  const stolen = await newClient();
  stolen.cookies.set("voic_reset", r.cookies.get("voic_reset"));
  await stolen.call("/auth/password/reset", { password: "New disposable password 2026" }, 400);
  await r.call("/auth/password/reset", { password: "short" }, 400);
  await r.call("/auth/password/reset", { token: "a".repeat(64), password }, 400);
  const oldGrant = r.cookies.get("voic_reset");
  await r.call("/auth/password/reset", { password: "New disposable password 2026" });
  assert.equal((await r.call("/auth/session")).user, null);
  await signed.call("/account/profile", undefined, 401);
  r.cookies.set("voic_reset", oldGrant);
  await r.call("/auth/password/reset", { password }, 400);
  await signed.call("/auth/session");
  await signed.call("/auth/login", { email: c.email, password }, 401);
  await signed.call("/auth/login", { email: c.email, password: "New disposable password 2026" });
  await cool(recovery);
  const expiry = {
    ...(await r.call("/auth/email-code/resend", { challengeId: recovery.challengeId })),
    email: c.email,
  };
  await r.call("/auth/password/code", data(expiry));
  await source.query(
    "UPDATE auth_password_reset_grants SET expiresAt=DATE_SUB(UTC_TIMESTAMP(3),INTERVAL 1 SECOND) WHERE consumedAt IS NULL",
  );
  await r.call("/auth/password/reset", { password }, 400);
  checked.push(stage);
  phase("IP limits and persistent production counters");
  resetIp();
  for (let i = 0; i < 10; i++)
    await r.call("/auth/password/forgot", { email: `absent-${i}@example.test`, lang: "en" });
  await r.call("/auth/password/forgot", { email: "absent-last@example.test", lang: "en" }, 429);
  const durable = new AuthRateLimit(source, { nodeEnv: "production" });
  const parallel = await Promise.allSettled(
    Array.from({ length: 8 }, () => durable.take("code-test", "isolated-ip", 5, 60000)),
  );
  assert.equal(parallel.filter((x) => x.status === "fulfilled").length, 5);
  checked.push(stage);
  fs.writeFileSync(
    ".tmp/email-code-verification.json",
    JSON.stringify(
      {
        passed: true,
        checkedAt: new Date().toISOString(),
        sourceDigest: emailCodeSourceDigest(),
        checked,
      },
      null,
      2,
    ),
  );
  process.stdout.write(
    `PASS: ${checked.length} isolated email-code security groups; mocked mail only.\n`,
  );
} catch {
  fs.writeFileSync(
    ".tmp/email-code-verification.json",
    JSON.stringify({ passed: false, stage, checkedAt: new Date().toISOString() }),
  );
  process.stderr.write(
    `Email-code verification stopped at: ${stage}. No credentials or code values printed.\n`,
  );
  process.exitCode = 1;
} finally {
  if (app) await app.close();
  if (source?.isInitialized) await source.destroy();
}
