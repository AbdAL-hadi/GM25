import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { Test } from "@nestjs/testing";
import type { NestExpressApplication } from "@nestjs/platform-express";
import type { Connection } from "mongoose";
import { getConnectionToken } from "@nestjs/mongoose";
import * as argon2 from "argon2";
import { ENVIRONMENT } from "../src/config/configuration.module.js";
import { AUTH_CONFIG, authConfiguration } from "../src/auth/auth.config.js";
import { EMAIL_CODE_KEY } from "../src/auth/email-code.crypto.js";
import { MongoAuthService } from "../src/auth/mongo-auth.module.js";
import { MongoIdentityStore, type MongoActionToken, type MongoSession,
  type MongoUser } from "../src/auth/mongo-identity.store.js";
import { MongoEmailCodeStore } from "../src/auth/mongo-email-code.store.js";
import { authActionTokenSchema, authSessionSchema, authUserSchema } from
  "../src/auth/mongo-identity.schemas.js";
import { passwordOptions } from "../src/auth/auth.shared.js";
import { MongoConnection } from "../src/database/mongodb/connection.js";
import { customerAuthDefinitions } from "../src/database/mongodb/customer-auth-schema.js";
import { loadMongoEnvironment, testMongoSettings } from "../src/database/mongodb/settings.js";
import { configureMongoCustomerHttp } from "../src/http/configure-mongo-customer-http.js";
import { MongoCustomerRuntimeModule } from "../src/mongo-customer-runtime.module.js";

test("customer-only MongoDB runtime preserves API, sessions and bilingual React pages", async () => {
  const settings = testMongoSettings(loadMongoEnvironment());
  const run = randomBytes(8).toString("hex");
  const names = {
    users: `auth_users_phase1_${run}`, sessions: `auth_sessions_phase1_${run}`,
    tokens: `auth_action_tokens_phase1_${run}`,
    limits: `auth_email_code_limits_phase1_${run}`,
    codes: `auth_email_codes_phase1_${run}`,
    grants: `auth_password_reset_grants_phase1_${run}`,
    rateLimits: `operational_rate_limits_phase1_${run}`,
  };
  const mapped = new Map([
    ["auth_users", names.users], ["auth_sessions", names.sessions],
    ["auth_action_tokens", names.tokens], ["auth_email_code_limits", names.limits],
    ["auth_email_codes", names.codes], ["auth_password_reset_grants", names.grants],
    ["operational_rate_limits", names.rateLimits],
  ]);
  const origin = "http://127.0.0.1:8443";
  const env = { nodeEnv: "test" as const, host: "127.0.0.1", port: 0,
    corsOrigins: [origin], trustProxy: [] as string[], mongo: settings,
    customerAuth: true, frontendDist: resolve("../frontend/dist") };
  const config = authConfiguration(env, { APP_URL: origin, MAIL_MODE: "capture" });
  const key = randomBytes(32);
  const deliveries: { to: string; purpose: string; code: string }[] = [];
  const created: string[] = [];
  let app: NestExpressApplication | undefined;
  let connection: Connection | undefined;
  let base = "";
  let cookie = "";
  let csrf = "";

  async function start() {
    const module = await Test.createTestingModule({ imports: [MongoCustomerRuntimeModule] })
      .overrideProvider(ENVIRONMENT).useValue(env)
      .overrideProvider(AUTH_CONFIG).useValue(config)
      .overrideProvider(EMAIL_CODE_KEY).useValue(key)
      .overrideProvider(MongoIdentityStore).useFactory({
        inject: [getConnectionToken()],
        factory: (mongo: Connection) => new MongoIdentityStore(mongo,
          mongo.model<MongoUser>(`Phase1User${run}`, authUserSchema.clone(), names.users),
          mongo.model<MongoSession>(`Phase1Session${run}`, authSessionSchema.clone(), names.sessions),
          mongo.model<MongoActionToken>(`Phase1Token${run}`,
            authActionTokenSchema.clone(), names.tokens),
          names.rateLimits, { grants: names.grants, codes: names.codes }),
      })
      .overrideProvider(MongoEmailCodeStore).useFactory({
        inject: [getConnectionToken()],
        factory: (mongo: Connection) => new MongoEmailCodeStore(mongo, key,
          async (to, purpose, code) => { deliveries.push({ to, purpose, code }); }, names),
      })
      .overrideProvider(MongoAuthService).useFactory({
        inject: [MongoIdentityStore, MongoEmailCodeStore, MongoConnection, AUTH_CONFIG],
        factory: (identity: MongoIdentityStore, codes: MongoEmailCodeStore,
          mongo: MongoConnection, authConfig: typeof config) => new MongoAuthService(
          identity, codes, mongo, authConfig, names.rateLimits, "staff_mfa_factors", true),
      })
      .compile();
    app = module.createNestApplication<NestExpressApplication>();
    connection = app.get<Connection>(getConnectionToken());
    configureMongoCustomerHttp(app, env);
    await app.listen(0, "127.0.0.1");
    const address = app.getHttpServer().address();
    if (!address || typeof address === "string") throw new Error("Unexpected HTTP address");
    base = `http://127.0.0.1:${address.port}`;
    config.origins.push(base);
    env.corsOrigins.push(base);
  }

  async function call(path: string, method = "GET", data?: object, extraCookie = "") {
    const response = await fetch(`${base}/api/v1${path}`, {
      method, headers: { Origin: origin,
        ...(method !== "GET" ? { "Content-Type": "application/json",
          "X-CSRF-Token": csrf } : {}),
        ...(cookie || extraCookie ? { Cookie: [cookie, extraCookie].filter(Boolean).join("; ") } : {}),
      }, body: data ? JSON.stringify(data) : method === "GET" ? undefined : "{}",
    });
    const setCookie = response.headers.get("set-cookie") ?? "";
    const next = setCookie.match(/(?:^|,\s*)(voic_session=[^;]*)/);
    if (next) cookie = next[1]!;
    return { status: response.status, json: await response.json() as Record<string, any>,
      setCookie };
  }

  try {
    await start();
    for (const definition of customerAuthDefinitions) {
      const name = mapped.get(definition.name)!;
      assert.equal(await connection!.db!.listCollections({ name }).hasNext(), false);
      await connection!.db!.createCollection(name, { validator: definition.validator,
        validationLevel: "strict", validationAction: "error" });
      created.push(name);
      for (const item of definition.indexes)
        await connection!.db!.collection(name).createIndex(item.keys, item.options);
    }
    const first = await call("/auth/session");
    assert.equal(first.status, 200);
    assert.equal(first.json.user, null);
    assert.match(first.setCookie, /HttpOnly/);
    assert.match(first.setCookie, /SameSite=Lax/);
    csrf = first.json.csrfToken;
    assert.match(csrf, /^[a-f0-9]{64}$/);
    assert.equal((await call("/account/profile")).status, 401);
    assert.equal((await call("/staff/access")).status, 503);
    assert.equal((await call("/account/inquiries")).status, 503);
    assert.equal((await call("/products", "POST")).status, 503);
    const invalidCsrf = await fetch(`${base}/api/v1/auth/register`, {
      method: "POST", headers: { Origin: origin, Cookie: cookie,
        "Content-Type": "application/json", "X-CSRF-Token": "0".repeat(64) }, body: "{}",
    });
    assert.equal(invalidCsrf.status, 403);
    const invalid = await call("/auth/register", "POST", { email: "invalid@example.test" });
    assert.equal(invalid.status, 400);

    const email = `phase1-${run}@example.test`;
    const password = "Customer phase one password 2026";
    const form = { name: "Phase one customer", kind: "individual", country: "PS",
      email, password, lang: "en", returnTo: "/account" };
    const registered = await call("/auth/register", "POST", form);
    assert.equal(registered.status, 201);
    assert.equal(registered.json.accepted, true);
    assert.equal(deliveries.length, 1);
    assert.equal(await connection!.db!.collection(names.users).countDocuments({ email }), 1);
    await assert.rejects(app!.get(MongoIdentityStore).createCustomer(form as any,
      "127.0.0.1"), (error: unknown) => error instanceof Error &&
      "status" in error && error.status === 409);
    assert.equal(await connection!.db!.collection(names.users).countDocuments({ email }), 1);
    await connection!.db!.collection(names.limits).updateOne({},
      { $set: { nextSendAt: new Date(0) } });
    const duplicate = await call("/auth/register", "POST", form);
    assert.equal(duplicate.status, 201);
    assert.equal(duplicate.json.accepted, registered.json.accepted);
    assert.equal(await connection!.db!.collection(names.users).countDocuments({ email }), 1);
    assert.equal(deliveries.length, 2);
    await connection!.db!.collection(names.limits).updateOne({},
      { $set: { nextSendAt: new Date(0) } });
    const resent = await call("/auth/email-code/resend", "POST",
      { challengeId: duplicate.json.challengeId });
    assert.equal(resent.status, 201);
    assert.equal(deliveries.length, 3);
    assert.equal((await call("/auth/verification/confirm", "POST", {
      challengeId: registered.json.challengeId, code: deliveries[0]!.code })).json.code,
    "EMAIL_CODE_SUPERSEDED");
    const invalidCode = deliveries[2]!.code === "00000000" ? "11111111" : "00000000";
    assert.equal((await call("/auth/verification/confirm", "POST", {
      challengeId: resent.json.challengeId, code: invalidCode })).json.code,
    "EMAIL_CODE_INVALID");
    const verified = await call("/auth/verification/confirm", "POST", {
      challengeId: resent.json.challengeId, code: deliveries[2]!.code });
    assert.equal(verified.status, 201);
    assert.equal((await call("/auth/verification/confirm", "POST", {
      challengeId: resent.json.challengeId, code: deliveries[2]!.code })).json.code,
    "EMAIL_CODE_USED");
    const otherEmail = `expired-${run}@example.test`;
    const expiring = await call("/auth/register", "POST", { ...form, email: otherEmail });
    assert.equal(expiring.status, 201);
    await connection!.db!.collection(names.codes).updateOne({ id: expiring.json.challengeId },
      { $set: { expiresAt: new Date(0) } });
    assert.equal((await call("/auth/verification/confirm", "POST", {
      challengeId: expiring.json.challengeId, code: deliveries[3]!.code })).json.code,
    "EMAIL_CODE_EXPIRED");

    assert.equal((await call("/auth/login", "POST", {
      email, password: "incorrect password" })).status, 401);
    const anonymousCookie = cookie;
    const loggedIn = await call("/auth/login", "POST", { email, password });
    assert.equal(loggedIn.status, 201);
    assert.equal(loggedIn.json.user.emailVerified, true);
    assert.notEqual(cookie, anonymousCookie);
    csrf = loggedIn.json.csrfToken;
    assert.equal((await call("/auth/session")).json.user.email, email);
    assert.equal((await call("/account/profile", "PATCH", {
      name: "Updated customer", kind: "company", company: "GM25 fixture",
      country: "PS", phone: "123" })).json.company, "GM25 fixture");
    await app!.close();
    app = undefined;
    await start();
    assert.equal((await call("/auth/session")).json.user.name, "Updated customer");
    await connection!.db!.collection(names.sessions).updateOne({ userId: loggedIn.json.user.id },
      { $set: { expiresAt: new Date(0) } });
    const expired = await call("/auth/session");
    assert.equal(expired.json.user, null);
    assert.equal(expired.json.sessionExpired, true);
    csrf = expired.json.csrfToken;
    const reLogin = await call("/auth/login", "POST", { email, password });
    assert.equal(reLogin.status, 201);
    csrf = reLogin.json.csrfToken;
    assert.equal((await call("/account/password", "POST", {
      currentPassword: "wrong", password: "New phase one password 2026" })).json.code,
    "INVALID_CURRENT_PASSWORD");
    const changed = await call("/account/password", "POST", {
      currentPassword: password, password: "New phase one password 2026" });
    assert.equal(changed.status, 201);
    assert.equal((await call("/auth/session")).json.user, null);
    csrf = (await call("/auth/session")).json.csrfToken;
    assert.equal((await call("/auth/login", "POST", { email, password })).status, 401);
    const newLogin = await call("/auth/login", "POST", {
      email, password: "New phase one password 2026" });
    assert.equal(newLogin.status, 201);
    csrf = newLogin.json.csrfToken;
    assert.equal((await call("/auth/logout", "POST")).status, 201);
    const afterLogout = await call("/auth/session");
    assert.equal(afterLogout.json.user, null);
    csrf = afterLogout.json.csrfToken;

    const forgot = await call("/auth/password/forgot", "POST", { email, lang: "en" });
    assert.equal(forgot.status, 201);
    const grant = await call("/auth/password/code", "POST", {
      challengeId: forgot.json.challengeId, code: deliveries.at(-1)!.code });
    assert.equal(grant.status, 201);
    const resetCookie = grant.setCookie.match(/voic_reset=[^;]*/)?.[0];
    assert.ok(resetCookie);
    const reset = await call("/auth/password/reset", "POST",
      { password: "Final phase one password 2026" }, resetCookie);
    assert.equal(reset.status, 201);
    assert.equal((await call("/auth/password/reset", "POST",
      { password: "Final phase one password 2026" }, resetCookie)).json.code,
    "RESET_AUTH_INVALID");
    assert.equal((await call("/auth/login", "POST", {
      email, password: "New phase one password 2026" })).status, 401);
    assert.equal((await call("/auth/login", "POST", {
      email, password: "Final phase one password 2026" })).status, 201);
    csrf = (await call("/auth/session")).json.csrfToken;

    const staffEmail = `staff-${run}@example.test`;
    await connection!.db!.collection(names.users).insertOne({
      id: "00000000-0000-4000-8000-000000000001", email: staffEmail,
      passwordHash: await argon2.hash(password, passwordOptions),
      role: "administrator", kind: "individual", name: "Isolated staff fixture",
      company: null, country: "PS", phone: null, emailVerifiedAt: new Date(),
      securityVersion: 0, createdAt: new Date(), suspendedAt: null, staffRevision: 0,
    });
    assert.equal((await call("/auth/login", "POST", {
      email: staffEmail, password })).status, 401);
    assert.equal(await connection!.db!.collection(names.sessions)
      .countDocuments({ userId: "00000000-0000-4000-8000-000000000001" }), 0);
    const bruteEmail = `brute-${run}@example.test`;
    for (let i = 0; i < 10; i++)
      assert.equal((await call("/auth/login", "POST", {
        email: bruteEmail, password: "incorrect password" })).status, 401);
    assert.equal((await call("/auth/login", "POST", {
      email: bruteEmail, password: "incorrect password" })).status, 429);

    const { chromium } = createRequire(resolve("../frontend/package.json"))("@playwright/test");
    const browser = await chromium.launch({ channel: "chrome", headless: true });
    try {
      for (const lang of ["ar", "en"] as const) {
        const context = await browser.newContext();
        try {
          const page = await context.newPage();
          const t = (ar: string, en: string) => lang === "ar" ? ar : en;
          const browserEmail = `browser-${lang}-${run}@example.test`;
          const deliveryIndex: number = deliveries.length;
          await page.goto(`${base}/register?lang=${lang}`);
          assert.equal(await page.locator("html").getAttribute("dir"),
            lang === "ar" ? "rtl" : "ltr");
          await page.getByLabel(t("الاسم الكامل", "Full name"), { exact: true })
            .fill("Browser customer");
          await page.getByLabel(t("الدولة", "Country"), { exact: true }).fill("Palestine");
          await page.getByLabel(t("البريد الإلكتروني", "Email"), { exact: true })
            .fill(browserEmail);
          await page.getByLabel(t("كلمة المرور", "Password"), { exact: true }).fill(password);
          await page.getByLabel(t("تأكيد كلمة المرور", "Confirm password"), { exact: true })
            .fill(password);
          await page.getByRole("button", { name: t("إنشاء الحساب", "Create account"), exact: true })
            .click();
          await page.waitForURL(/verify-email/);
          assert.equal(deliveries.length, deliveryIndex + 1);
          await page.locator(".email-code-input").fill(deliveries[deliveryIndex]!.code);
          await page.getByRole("button", { name: t("تأكيد البريد الإلكتروني", "Confirm email"),
            exact: true }).click();
          await page.getByRole("heading", { name: t("تم تأكيد البريد الإلكتروني", "Email verified"),
            exact: true }).waitFor();
          await page.getByRole("link", { name: t("متابعة", "Continue"), exact: true }).click();
          await page.waitForURL(/login/);
          await page.getByLabel(t("البريد الإلكتروني", "Email"), { exact: true })
            .fill(browserEmail);
          await page.getByLabel(t("كلمة المرور", "Password"), { exact: true }).fill(password);
          await page.getByRole("button", { name: t("تسجيل الدخول", "Sign in"), exact: true })
            .click();
          await page.waitForURL((url: URL) => url.pathname.startsWith("/account"));
          await page.reload();
          await page.getByRole("button", { name: t("تسجيل الخروج", "Log out"), exact: true })
            .click();
          await page.waitForURL(/login/);
        } finally { await context.close(); }
      }
    } finally { await browser.close(); }
    assert.equal(await connection!.db!.collection(names.users).countDocuments(), 5);
  } finally {
    try {
      if (connection?.db) for (const name of created.reverse())
        await connection.db.dropCollection(name);
    } finally { if (app) await app.close(); }
  }
});
