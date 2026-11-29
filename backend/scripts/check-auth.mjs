import { runSecurityUi } from "../../frontend/e2e/staff-security.mjs";
import { checkRelease } from "./check-release.mjs";
import { runReleaseUi } from "../../frontend/e2e/release-quality.mjs";
import { checkSecurity } from "./check-security.mjs";
import { completeStaff } from "./test-staff-mfa.mjs";
import { randomBytes as securityRandom } from "node:crypto";
process.env.MFA_ENCRYPTION_KEY = securityRandom(32).toString("base64");
process.env.EMAIL_CODE_HMAC_KEY = securityRandom(32).toString("base64");
import { checkContent } from "./check-content.mjs";
import { runContentUi } from "../../frontend/e2e/content-workflow.mjs";
import sharp from "sharp";
import { importDevelopmentContent } from "../.tmp/auth-build/content/import.js";
import "reflect-metadata";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { DataSource } from "typeorm";
import * as argon2 from "argon2";
import { NestFactory } from "@nestjs/core";
import { loadEnvironment } from "../.tmp/auth-build/config/environment.js";
import { databaseOptions } from "../.tmp/auth-build/database/options.js";
import { AppModule } from "../.tmp/auth-build/app.module.js";
import { configureHttp } from "../.tmp/auth-build/http/configure-http.js";
import { seedCatalog } from "../.tmp/auth-build/catalog/seed.js";
import { AuthUser, AuthSession } from "../.tmp/auth-build/auth/auth.entities.js";
import { AuthService, hashToken, passwordOptions } from "../.tmp/auth-build/auth/auth.service.js";
import { AuthRateLimit } from "../.tmp/auth-build/auth/rate-limit.js";
import { authConfiguration } from "../.tmp/auth-build/auth/auth.config.js";
import { DatabaseService } from "../.tmp/auth-build/database/database.service.js";
import {
  CustomerInquiry,
  InquiryLine,
  InquiryHistory,
  InquiryNotification,
} from "../.tmp/auth-build/inquiries/inquiry.entities.js";
import { checkStaffWorkflow } from "./check-staff-workflow.mjs";
import { runStaffUi } from "../../frontend/e2e/staff-workflow.mjs";
import { checkInquiries } from "./check-inquiries.mjs";
import { runInquiryUi } from "../../frontend/e2e/inquiries-flow.mjs";
import { runAuthUi } from "../../frontend/e2e/auth-flow.mjs";

let source,
  app,
  webProcess,
  stage = "target validation";
function phase(value) {
  stage = value;
  fs.writeFileSync(
    ".tmp/auth-test-progress.json",
    JSON.stringify({ stage, checkedAt: new Date().toISOString() }),
  );
}
const front = "http://127.0.0.1:8444";
const scope = fs.existsSync(".tmp/verification-scope.json")
  ? JSON.parse(fs.readFileSync(".tmp/verification-scope.json", "utf8")).scope
  : "all";
if (!["all", "staff", "regression", "content", "security", "release-probe"].includes(scope))
  throw new Error("Invalid verification scope");
process.env.APP_URL = front;
process.env.CORS_ORIGINS = front;
process.env.MAIL_MODE = "capture";
process.env.STAFF_INQUIRY_WRITES = "true";
process.env.MEDIA_TEST_NAME = "check-" + randomBytes(8).toString("hex");
const ownedMediaRoot = path.resolve(".tmp/media-test-" + process.env.MEDIA_TEST_NAME);
assert.equal(fs.existsSync(ownedMediaRoot), false);
process.env.MAIL_CAPTURE_NAME = `auth-test-${randomBytes(6).toString("hex")}`;
const mailDir = path.resolve(".tmp", process.env.MAIL_CAPTURE_NAME);
const password = "test-only long password 2026";
const profile = { name: "Test customer", kind: "individual", country: "Palestine" };
function captured(email, purpose) {
  const entries = fs
    .readdirSync(mailDir)
    .map((name) => ({
      file: path.join(mailDir, name),
      time: fs.statSync(path.join(mailDir, name)).mtimeMs,
    }))
    .sort((a, b) => b.time - a.time);
  for (const { file } of entries) {
    const message = JSON.parse(fs.readFileSync(file, "utf8"));
    if (
      JSON.stringify(message.to).includes(email) &&
      (purpose === "verify"
        ? /Verify your email|تأكيد البريد الإلكتروني/
        : /Reset your password|استعادة كلمة المرور/
      ).test(message.subject)
    ) {
      const code = message.text.match(/(?:^|\n)([0-9]{8})(?:\n|$)/)?.[1];
      if (code) return { code };
    }
  }
  throw Error("Expected captured code missing");
}

try {
  const env = loadEnvironment();
  assert.equal(env.nodeEnv, "test");
  assert.match(env.dbDatabase, /^voic_test_[a-f0-9]{16}$/);
  assert.equal(env.dbUsername, env.dbDatabase);
  assert.equal(process.env.CONFIRM_DISPOSABLE_DATABASE, "yes");
  // Test factors use a fresh process-only key, independent of the developer's .env key.
  process.env.MFA_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  fs.rmSync(".tmp/auth-verification.json", { force: true });
  source = new DataSource(databaseOptions(env));
  await source.initialize();
  // Reruns are confined to the fresh database owned by the interactive helper. Refuse
  // any unknown table instead of adopting/resetting an existing unrelated database.
  const names = (
    await source.query(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema=DATABASE()",
    )
  ).map((r) => r.name);
  const owned = [
    "auth_password_reset_grants",
    "auth_email_codes",
    "auth_email_code_limits",
    "operational_rate_limits",
    "staff_recovery_codes",
    "staff_mfa_factors",
    "staff_invitations",
    "staff_audit_events",
    "staff_administration_lock",
    "content_media_usage",
    "staff_editorial_events",
    "content_revisions",
    "content_documents",
    "content_media",
    "content_write_lock",
    "inquiry_audit_events",
    "inquiry_internal_notes",
    "inquiry_messages",
    "inquiry_actions",
    "inquiry_notifications",
    "customer_inquiry_history",
    "customer_inquiry_lines",
    "customer_inquiries",
    "auth_action_tokens",
    "auth_sessions",
    "auth_users",
    "catalog_packages",
    "catalog_translations",
    "catalog_terms",
    "catalog_products",
    "voic_migrations",
  ];
  assert.ok(names.every((n) => owned.includes(n)));
  for (const name of owned) if (names.includes(name)) await source.query(`DROP TABLE \`${name}\``);
  phase("migrations and catalog preservation");
  assert.equal((await source.runMigrations()).length, 8);
  assert.equal((await source.runMigrations()).length, 0);
  assert.deepEqual(await seedCatalog(source), { inserted: 11, skipped: 0 });
  await source.query(
    "INSERT INTO auth_users (id,email,passwordHash,role,kind,name,company,country,phone,emailVerifiedAt,securityVersion,createdAt) VALUES ('00000000-0000-4000-8000-000000000001','preserved@example.test','test-only','customer','individual','Preserved',NULL,'PS',NULL,NULL,0,UTC_TIMESTAMP())",
  );
  const preserveId = "00000000-0000-4000-8000-000000000002",
    now = new Date("2026-01-01T00:00:00Z");
  await source.getRepository(CustomerInquiry).insert({
    id: preserveId,
    userId: "00000000-0000-4000-8000-000000000001",
    creationKey: "00000000-0000-4000-8000-000000000003",
    reference: "VOIC-PRESERVED",
    status: "submitted",
    revision: 2,
    lang: "en",
    fields: {
      kind: "individual",
      name: "Preserved",
      company: "",
      destination: "PS",
      phone: "",
      notes: "Legacy request",
    },
    contactEmail: "preserved@example.test",
    submissionKey: "00000000-0000-4000-8000-000000000004",
    submittedRevision: 1,
    createdAt: now,
    updatedAt: now,
    submittedAt: now,
  });
  await source.getRepository(InquiryLine).insert({
    id: "00000000-0000-4000-8000-000000000005",
    inquiryId: preserveId,
    position: 0,
    productId: "ghazal",
    packageId: null,
    quantity: "5",
    unit: "kg",
    requirements: "Legacy packaging discussion",
    snapshot: { name: "Legacy snapshot", description: "Preserved at submission", package: null },
  });
  await source.getRepository(InquiryHistory).insert({
    id: "00000000-0000-4000-8000-000000000006",
    inquiryId: preserveId,
    status: "submitted",
    occurredAt: now,
  });
  await source.getRepository(InquiryNotification).insert({
    id: "00000000-0000-4000-8000-000000000007",
    inquiryId: preserveId,
    audience: "customer",
    recipient: "preserved@example.test",
    state: "captured",
    attempts: 1,
    nextAttemptAt: now,
  });
  const legacyBefore = JSON.stringify(
    await source.getRepository(CustomerInquiry).findOneBy({ id: preserveId }),
  );
  const snapshotBefore = JSON.stringify(
    await source.getRepository(InquiryLine).findOneBy({ inquiryId: preserveId }),
  );
  await source.undoLastMigration();
  await source.undoLastMigration();
  await source.undoLastMigration();
  assert.equal(Number((await source.query("SELECT COUNT(*) AS n FROM auth_users"))[0].n), 1);
  assert.equal(Number((await source.query("SELECT COUNT(*) AS n FROM catalog_products"))[0].n), 11);
  assert.equal((await source.runMigrations()).length, 3);
  assert.equal(
    JSON.stringify(await source.getRepository(CustomerInquiry).findOneBy({ id: preserveId })),
    legacyBefore,
  );
  assert.equal(
    JSON.stringify(await source.getRepository(InquiryLine).findOneBy({ inquiryId: preserveId })),
    snapshotBefore,
  );
  assert.equal(await source.getRepository(InquiryHistory).countBy({ inquiryId: preserveId }), 1);
  assert.equal(
    await source.getRepository(InquiryNotification).countBy({ inquiryId: preserveId }),
    1,
  );
  await source.getRepository(CustomerInquiry).delete({ id: preserveId });
  await source.query("DELETE FROM auth_users WHERE id='00000000-0000-4000-8000-000000000001'");
  assert.deepEqual(await seedCatalog(source), { inserted: 0, skipped: 11 });
  async function openApp(port = 0) {
    app = await NestFactory.create(AppModule, {
      bodyParser: false,
      logger: false,
      abortOnError: false,
    });
    configureHttp(app, env);
    await app.listen(port, "127.0.0.1");
    return `${await app.getUrl()}/api/v1`;
  }
  let base = await openApp();
  const client = () => ({
    cookie: "",
    csrf: "",
    resetCookie: "",
    async request(route, body, expected = body === undefined ? 200 : 201, extra = {}) {
      const response = await fetch(base + route, {
        method: body === undefined ? "GET" : route === "/account/profile" ? "PATCH" : "POST",
        headers: {
          Origin: front,
          ...(this.cookie
            ? { Cookie: this.cookie + (this.resetCookie ? "; " + this.resetCookie : "") }
            : {}),
          ...(body === undefined
            ? {}
            : { "Content-Type": "application/json", "X-CSRF-Token": this.csrf }),
          ...extra,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      for (const c of response.headers.getSetCookie())
        if (c.startsWith("voic_session=")) this.cookie = c.split(";")[0];
        else if (c.startsWith("voic_reset=")) this.resetCookie = c.split(";")[0];
      assert.equal(response.status, expected);
      const result = await response.json();
      if (result.session?.csrfToken) this.csrf = result.session.csrfToken;
      if (result.csrfToken) this.csrf = result.csrfToken;
      return result;
    },
  });
  const a = client(),
    b = client(),
    c = client();
  const bootstrap = await a.request("/auth/session");
  assert.equal(bootstrap.user, null);
  assert.match(bootstrap.csrfToken, /^[a-f0-9]{64}$/);
  await b.request("/auth/session");
  await c.request("/auth/session");
  await a.request("/account/profile", undefined, 401);
  await a.request("/auth/login", { email: "none@example.test", password }, 403, {
    "X-CSRF-Token": "",
  });
  await a.request("/auth/login", { email: "none@example.test", password }, 403, { Origin: "" });
  await a.request("/auth/login", { email: "none@example.test", password }, 403, {
    Origin: "https://attacker.invalid",
  });
  phase("registration and concurrent unique identity");
  const email = "concurrent@example.test";
  const dto = {
    ...profile,
    email,
    password,
    lang: "en",
    returnTo: "/inquiries/new?products=ghazal,nabateen",
  };
  await a.request("/auth/register", { ...dto, role: "administrator" }, 400);
  const registration = await a.request("/auth/register", dto);
  await b.request("/auth/register", { ...dto, email: email.toUpperCase() }, 429);
  assert.equal(registration.accepted, true);
  const users = source.getRepository(AuthUser),
    sessions = source.getRepository(AuthSession);
  assert.equal(await users.countBy({ email }), 1);
  let u = await users
    .createQueryBuilder("u")
    .addSelect("u.passwordHash")
    .where("u.email=:email", { email })
    .getOneOrFail();
  assert.equal(u.role, "customer");
  assert.ok(await argon2.verify(u.passwordHash, password));
  assert.equal(registration.returnTo, "/inquiries/new?products=ghazal%2Cnabateen");
  phase("sessions rotation csrf and ownership");
  const anonymous = { ...a };
  let session = await a.request("/auth/login", { email, password });
  assert.equal(session.user.emailVerified, false);
  assert.equal(session.user.role, "customer");
  assert.ok(!/password|tokenHash|securityVersion|createdAt/.test(JSON.stringify(session.user)));
  const saved = await sessions.findOneByOrFail({ tokenHash: hashToken(a.cookie.split("=")[1]) });
  assert.notEqual(saved.tokenHash, a.cookie.split("=")[1]);
  await anonymous.request("/auth/logout", {}, 403);
  const old = { ...a };
  await a.request("/auth/login", { email, password });
  await old.request("/account/profile", undefined, 401);
  await a.request("/auth/logout", {}, 403, { "X-CSRF-Token": old.csrf });
  await a.request("/staff/access", undefined, 403);
  await a.request("/account/profile", { ...profile, id: "another-user" }, 400);
  await a.request("/account/profile", { ...profile, role: "sales" }, 400);
  await a.request("/account/profile/another-user", undefined, 404);
  await a.request("/account/profile?userId=another-user", undefined, 400);
  const updated = await a.request(
    "/account/profile",
    {
      name: "Edited customer",
      kind: "company",
      company: "Test company",
      country: "Palestine",
      phone: "123",
    },
    200,
  );
  assert.equal(updated.id, u.id);
  assert.equal(updated.company, "Test company");
  await c.request("/auth/register", { ...dto, email: "second@example.test" });
  await c.request("/auth/login", { email: "second@example.test", password });
  assert.notEqual((await c.request("/account/profile")).id, u.id);
  assert.equal((await a.request("/account/profile")).name, "Edited customer");
  phase("verification expiry atomic use and resend");
  await source.query(
    "UPDATE auth_email_code_limits SET nextSendAt=DATE_SUB(UTC_TIMESTAMP(3),INTERVAL 1 SECOND)",
  );
  const fresh = await a.request("/auth/verification/resend", {
    email,
    lang: "en",
    returnTo: dto.returnTo,
  });
  const verifyBody = { challengeId: fresh.challengeId, code: captured(email, "verify").code };
  await b.request("/auth/verification/confirm", verifyBody, 400);
  await a.request("/auth/verification/confirm", verifyBody);
  await a.request("/auth/verification/confirm", verifyBody, 400);
  assert.equal((await a.request("/auth/session")).user.emailVerified, true);
  app
    .get(AuthService)
    .requireVerified({ auth: { user: await users.findOneByOrFail({ id: u.id }) } });
  assert.throws(() =>
    app
      .get(AuthService)
      .requireVerified({ auth: { user: { role: "customer", emailVerifiedAt: null } } }),
  );
  phase("password recovery and revocation");
  const forgot = await b.request("/auth/password/forgot", { email, lang: "en" });
  const neutral = await b.request("/auth/password/forgot", {
    email: "absent@example.test",
    lang: "en",
  });
  assert.deepEqual(Object.keys(forgot), Object.keys(neutral));
  const nextPassword = "new test password 2026";
  await b.request("/auth/password/reset", { password: nextPassword }, 400);
  await b.request("/auth/password/code", {
    challengeId: forgot.challengeId,
    code: captured(email, "reset").code,
  });
  await b.request("/auth/password/reset", { password: nextPassword });
  await b.request("/auth/password/reset", { password: nextPassword }, 400);
  await a.request("/account/profile", undefined, 401);
  await a.request("/auth/session");
  await a.request("/auth/login", { email, password }, 401);
  await a.request("/auth/login", { email, password: nextPassword });
  await b.request("/auth/login", { email, password: nextPassword });
  await a.request("/account/password", { currentPassword: "wrong", password }, 400);
  await a.request("/account/profile");
  await a.request("/account/password", { currentPassword: nextPassword, password });
  await b.request("/account/profile", undefined, 401);
  await a.request("/account/profile", undefined, 401);
  await a.request("/auth/session");
  await a.request("/auth/login", { email, password });
  const beforeLogout = { ...a };
  await a.request("/auth/logout", {});
  await beforeLogout.request("/account/profile", undefined, 401);
  await a.request("/auth/session");
  await a.request("/auth/login", { email, password });
  await sessions.update(
    { tokenHash: hashToken(a.cookie.split("=")[1]) },
    { expiresAt: new Date(Date.now() - 60000) },
  );
  await a.request("/account/profile", undefined, 401);
  phase("roles cookies and rate limits");
  await users.update({ id: u.id }, { role: "sales" });
  await a.request("/auth/session");
  await a.request("/auth/login", { email, password });
  await a.request("/staff/access", undefined, 403);
  await completeStaff((...args) => a.request(...args), email, password);
  assert.equal((await a.request("/staff/access")).role, "sales");
  await a.request("/account/profile", undefined, 403);
  await users.update({ id: u.id }, { role: "customer" });
  const conf = authConfiguration(env);
  let cookieOptions;
  const production = new AuthService(
    source,
    new DatabaseService(source, env),
    { ...conf, production: true },
    null,
    new AuthRateLimit(),
  );
  await production.current(
    { socket: { remoteAddress: "test-production" } },
    {
      cookie(name, value, options) {
        assert.equal(name, "__Host-voic_session");
        cookieOptions = options;
      },
    },
  );
  assert.equal(cookieOptions.httpOnly, true);
  assert.equal(cookieOptions.secure, true);
  assert.equal(cookieOptions.sameSite, "lax");
  assert.equal(cookieOptions.path, "/");
  assert.equal(cookieOptions.domain, undefined);
  const rate = client();
  await rate.request("/auth/session");
  for (let i = 0; i < 10; i++)
    await rate.request("/auth/login", { email: "limited@example.test", password }, 401);
  await rate.request("/auth/login", { email: "limited@example.test", password }, 429);
  // Code quotas, cooldown and concurrency are covered by check-email-codes.mjs.
  phase("staff MFA administration and audit security");
  await app.close();
  app = undefined;
  base = await openApp();
  const securityResult = await checkSecurity({ source, base, front, password, mailDir });
  phase("inquiry ownership concurrency snapshots and notifications");
  await app.close();
  app = undefined;
  base = await openApp();
  const inquiryResult = await checkInquiries({ app, source, base, front, password, captured });
  phase("staff workflow security and persistence");
  await importDevelopmentContent(source);
  const staffResult = await checkStaffWorkflow({ app, source, base, front, password, captured });
  phase("content publication media and permissions");
  await app.close();
  app = undefined;
  base = await openApp();
  const contentResult = await checkContent({ app, source, base, front, password });
  await sharp({ create: { width: 96, height: 64, channels: 4, background: "#78845d" } })
    .png()
    .toFile(".tmp/content-upload.png");
  if (scope === "release-probe") {
    assert.equal(process.env.RELEASE_VERIFICATION, "yes");
    phase("targeted release diagnostic probe; no browser or restore acceptance");
    await app.close();
    app = undefined;
    base = await openApp();
    const result = await checkRelease({
      app,
      source,
      base,
      front,
      password,
      mediaRoot: ownedMediaRoot,
      restoreRequired: false,
    });
    fs.writeFileSync(
      ".tmp/release-probe-verification.json",
      JSON.stringify({
        checkedAt: new Date().toISOString(),
        result,
        completeAcceptance: false,
      }),
    );
    process.stdout.write(
      "PASS: targeted diagnostic probe only; full browser/restore acceptance still required.\n",
    );
  } else {
    phase("real browser flows and private cache isolation");
    // New app resets only its in-memory limits. The disposable database remains intact.
    await app.close();
    app = undefined;
    base = await openApp();
    assert.equal((await (await fetch(base + "/products?pageSize=50")).json()).total, 11);
    const frontendDir = path.resolve("../frontend");
    const checkPort = await import("node:net");
    await new Promise((resolve, reject) => {
      const probe = checkPort.createServer();
      probe.once("error", reject);
      probe.listen(8444, "127.0.0.1", () => probe.close(resolve));
    });
    const output = fs.openSync(".tmp/auth-web.log", "w");
    webProcess = spawn(
      process.execPath,
      [
        path.join(frontendDir, "node_modules/vite/bin/vite.js"),
        "--host",
        "127.0.0.1",
        "--port",
        "8444",
      ],
      {
        cwd: frontendDir,
        env: { ...process.env, VITE_API_BASE_URL: base.replace(/\/api\/v1$/, ""), PORT: "8444" },
        stdio: ["ignore", output, output],
        windowsHide: true,
      },
    );
    fs.closeSync(output);
    for (let i = 0; i < 100; i++) {
      try {
        if ((await fetch(front)).ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    const browserResult = ["staff", "content", "security"].includes(scope)
      ? undefined
      : await runAuthUi({
          front,
          base,
          mailDir,
          captured,
          password,
          source,
          AuthSession,
          AuthUser,
        });
    await app.close();
    app = undefined;
    base = await openApp(Number(new URL(base).port));
    phase("real inquiry browser flows");
    const inquiryBrowserResult = ["staff", "content", "security"].includes(scope)
      ? undefined
      : await runInquiryUi({
          front,
          base,
          captured,
          password,
          source,
          AuthUser,
        });
    await app.close();
    app = undefined;
    base = await openApp(Number(new URL(base).port));
    phase("staff customer browser workflow");
    const staffBrowserResult = ["regression", "content", "security"].includes(scope)
      ? undefined
      : await runStaffUi({ front, base, password, source, AuthUser });
    await app.close();
    app = undefined;
    base = await openApp(Number(new URL(base).port));
    phase("content browser workflow");
    const contentBrowserResult =
      scope === "content" || scope === "all"
        ? await runContentUi({
            front,
            base,
            password,
            source,
            AuthUser,
            persistedMediaUrl: contentResult.mediaPersistenceUrl,
          })
        : undefined;
    phase("staff security real browser");
    const securityBrowserResult = ["security", "all"].includes(scope)
      ? await runSecurityUi({ front, base, password, source, AuthUser, mailDir })
      : undefined;
    phase("public catalog browser regression");
    await new Promise((resolve, reject) => {
      const runner = spawn(
        process.execPath,
        [
          path.join(frontendDir, "node_modules/@playwright/test/cli.js"),
          "test",
          "e2e/catalog.spec.ts",
        ],
        {
          cwd: frontendDir,
          env: {
            ...process.env,
            VOIC_E2E_EXTERNAL_SERVERS: "yes",
            VOIC_E2E_FRONTEND_URL: front,
            VOIC_E2E_API_URL: base.replace(/\/api\/v1$/, ""),
          },
          stdio: "ignore",
          windowsHide: true,
        },
      );
      runner.once("error", reject);
      runner.once("exit", (code) =>
        code === 0 ? resolve() : reject(new Error("Catalog regression failed")),
      );
    });
    let releaseResult, releaseBrowserResult;
    if (process.env.RELEASE_VERIFICATION === "yes") {
      phase("integrated public responsive and accessibility sweep");
      releaseBrowserResult = await runReleaseUi({ front });
      phase("integrated production load and restore rehearsal");
      await app.close();
      app = undefined;
      base = await openApp(Number(new URL(base).port));
      releaseResult = await checkRelease({
        app,
        source,
        base,
        front,
        password,
        mediaRoot: ownedMediaRoot,
      });
    }
    fs.writeFileSync(
      ".tmp/auth-verification.json",
      JSON.stringify({
        passed: true,
        checkedAt: new Date().toISOString(),
        scope,
        securityResult,
        securityBrowserResult,
        browserResult,
        inquiryResult,
        inquiryBrowserResult,
        staffResult,
        staffBrowserResult,
        contentResult,
        contentBrowserResult,
        catalogBrowserTests: 9,
        releaseResult,
        releaseBrowserResult,
      }),
    );
    fs.copyFileSync(".tmp/auth-verification.json", `.tmp/${scope}-verification.json`);
    fs.rmSync(".tmp/auth-failure.json", { force: true });
    fs.rmSync(".tmp/auth-ui-failure.json", { force: true });
    fs.rmSync(".tmp/inquiry-ui-failure.json", { force: true });
    fs.rmSync(".tmp/staff-ui-failure.json", { force: true });
    if (releaseResult?.restore?.passed)
      fs.rmSync(".tmp/accessibility-findings.json", { force: true });
    process.stdout.write(
      "PASS: disposable auth migrations, unique registration, Argon2id, sessions/CSRF/roles/ownership, code single use, capture email, recovery/password/session revocation, rate limits and real browser flows.\n",
    );
  }
} catch (error) {
  fs.writeFileSync(
    ".tmp/auth-failure.json",
    JSON.stringify({
      stage,
      kind: error?.name,
      ...(typeof error?.actual === "number" ? { actual: error.actual } : {}),
      ...(typeof error?.expected === "number" ? { expected: error.expected } : {}),
    }),
  );
  process.stderr.write(
    `Disposable auth verification failed during: ${stage}. Secrets and SQL are not logged.\n`,
  );
  process.exitCode = 1;
} finally {
  if (webProcess?.pid && webProcess.exitCode === null) {
    try {
      if (process.platform === "win32")
        execFileSync("taskkill.exe", ["/PID", String(webProcess.pid), "/T", "/F"], {
          stdio: "ignore",
        });
      else {
        webProcess.kill("SIGTERM");
        await new Promise((resolve) => webProcess.once("exit", resolve));
      }
    } catch {}
  }
  if (app) await app.close();
  if (source?.isInitialized) await source.destroy();
  if (
    fs.existsSync(ownedMediaRoot) &&
    fs.realpathSync(ownedMediaRoot) === ownedMediaRoot &&
    path.dirname(ownedMediaRoot) === path.resolve(".tmp")
  )
    fs.rmSync(ownedMediaRoot, { recursive: true });
}
