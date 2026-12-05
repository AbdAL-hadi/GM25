import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { randomUUID } from "node:crypto";
import * as argon2 from "argon2";
import { generate } from "otplib";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { Test } from "@nestjs/testing";
import type { NestExpressApplication } from "@nestjs/platform-express";
import type { Connection } from "mongoose";
import { getConnectionToken } from "@nestjs/mongoose";
import { ENVIRONMENT } from "../src/config/configuration.module.js";
import { AUTH_CONFIG, authConfiguration } from "../src/auth/auth.config.js";
import { EMAIL_CODE_KEY } from "../src/auth/email-code.crypto.js";
import { MongoAuthModule, MongoAuthService } from "../src/auth/mongo-auth.module.js";
import { MongoIdentityStore, type MongoActionToken, type MongoSession,
  type MongoUser } from "../src/auth/mongo-identity.store.js";
import { MongoEmailCodeStore } from "../src/auth/mongo-email-code.store.js";
import { authActionTokenSchema, authSessionSchema, authUserSchema,
  emailCodeChallengeSchema, emailCodeLimitSchema, passwordResetGrantSchema,
} from "../src/auth/mongo-identity.schemas.js";
import { operationalRateLimitSchema } from "../src/security/mongo-security.schemas.js";
import { operationalDefinition } from "../src/database/mongodb/operational-schema.js";
import { MongoConnection } from "../src/database/mongodb/connection.js";
import { MongoMfaModule } from "../src/security/mongo-mfa.module.js";
import { MongoMfaStore } from "../src/security/mongo-mfa.store.js";
import { staffAuditSchema, staffFactorSchema, staffRecoverySchema } from "../src/security/mongo-security.schemas.js";
import { passwordOptions } from "../src/auth/auth.shared.js";
import { loadMongoEnvironment, testMongoSettings } from "../src/database/mongodb/settings.js";
import { configureMongoHttp } from "../src/http/configure-mongo-http.js";
import { MongoPublicPreviewModule } from "../src/mongo-public-preview.module.js";
import { MONGO_INQUIRY_RATE_COLLECTION, MONGO_INQUIRY_SCOPE,
  MongoInquiryReadModule } from "../src/inquiries/mongo-inquiry-read.module.js";
import { HistoryScope } from "../src/content/history-scope.js";
import { historyHash, historyKinds, type HistoryRows } from "../src/content/history-data.js";
import { catalogCollections } from "../src/catalog/mongo-catalog.schema.js";
import { MongoEditorialStore } from "../src/content/mongo-editorial.store.js";
import { journalNames } from "../src/content/editorial-journal.js";

test("real MongoDB HTTP registration, verification, profile, login and recovery keep API contracts", async () => {
  const settings = testMongoSettings(loadMongoEnvironment());
  const run = randomBytes(8).toString("hex");
  const names = {
    users: `users_auth_api_${run}`, sessions: `sessions_auth_api_${run}`,
    limits: `limits_auth_api_${run}`, codes: `codes_auth_api_${run}`,
    grants: `grants_auth_api_${run}`, rateLimits: `rate_auth_api_${run}`,
    tokens: `tokens_auth_api_${run}`, factors: `factors_auth_api_${run}`,
    recovery: `recovery_auth_api_${run}`, audit: `audit_auth_api_${run}`,
  };
  const origin = "http://127.0.0.1:8443";
  const env = { nodeEnv: "test" as const, host: "127.0.0.1", port: 0,
    corsOrigins: [origin], trustProxy: [] as string[], mongo: settings,
    frontendDist: resolve("../frontend/dist") };
  const config = authConfiguration(env, { APP_URL: origin, MAIL_MODE: "capture" });
  const deliveries: { purpose: string; code: string }[] = [];
  const inquiryScope = randomBytes(16).toString("hex");
  const module = await Test.createTestingModule({
    imports: [MongoPublicPreviewModule, MongoAuthModule, MongoMfaModule, MongoInquiryReadModule],
  })
    .overrideProvider(ENVIRONMENT).useValue(env)
    .overrideProvider(AUTH_CONFIG).useValue(config)
    .overrideProvider(EMAIL_CODE_KEY).useValue(randomBytes(32))
    .overrideProvider(MONGO_INQUIRY_SCOPE).useValue(inquiryScope)
    .overrideProvider(MONGO_INQUIRY_RATE_COLLECTION).useValue(names.rateLimits)
    .overrideProvider(MongoIdentityStore).useFactory({
      inject: [getConnectionToken()],
      factory: (connection: Connection) => new MongoIdentityStore(connection,
        connection.model<MongoUser>(`RunUser${run}`, authUserSchema.clone(), names.users),
        connection.model<MongoSession>(`RunSession${run}`, authSessionSchema.clone(), names.sessions),
        connection.model<MongoActionToken>(`RunToken${run}`, authActionTokenSchema.clone(), names.tokens),
        names.rateLimits, { grants: names.grants, codes: names.codes }),
    })
    .overrideProvider(MongoEmailCodeStore).useFactory({
      inject: [getConnectionToken()],
      factory: (connection: Connection) => new MongoEmailCodeStore(connection, randomBytes(32),
        async (_to, purpose, code) => { deliveries.push({ purpose, code }); }, names),
    })
    .overrideProvider(MongoAuthService).useFactory({
      inject: [MongoIdentityStore, MongoEmailCodeStore, MongoConnection, AUTH_CONFIG],
      factory: (identity: MongoIdentityStore, codes: MongoEmailCodeStore,
        connection: MongoConnection, authConfig: typeof config) =>
        new MongoAuthService(identity, codes, connection, authConfig, names.rateLimits, names.factors),
    })
    .overrideProvider(MongoMfaStore).useFactory({
      inject: [getConnectionToken()],
      factory: (connection: Connection) => new MongoMfaStore(connection, randomBytes(32), {
        users: names.users, sessions: names.sessions, factors: names.factors,
        recovery: names.recovery, audit: names.audit, limits: names.rateLimits,
      }),
    })
    .compile();
  const app = module.createNestApplication<NestExpressApplication>();
  const connection = app.get<Connection>(getConnectionToken());
  const created: string[] = [];
  let inquiryScopeOwner: HistoryScope | undefined;
  try {
    const schemas = [authUserSchema, authSessionSchema, emailCodeLimitSchema,
      emailCodeChallengeSchema, passwordResetGrantSchema, operationalRateLimitSchema,
      authActionTokenSchema, staffFactorSchema, staffRecoverySchema, staffAuditSchema];
    for (const [index, name] of Object.values(names).entries()) {
      assert.equal(await connection.db!.listCollections({ name }).hasNext(), false);
      const definition = operationalDefinition(name, schemas[index]!);
      await connection.db!.createCollection(name, { validator: definition.validator,
        validationLevel: "strict", validationAction: "error" });
      created.push(name);
      for (const item of definition.indexes)
        await connection.db!.collection(name).createIndex(item.keys, item.options);
    }
    const baseline = Object.fromEntries(historyKinds.map((kind) => [kind, []])) as unknown as HistoryRows;
    for (const kind of ["products", "terms", "packages"] as const)
      baseline[kind] = await connection.db!.collection(catalogCollections[kind])
        .find({}, { projection: { _id: 0 } }).toArray();
    inquiryScopeOwner = new HistoryScope(inquiryScope, historyHash(baseline), true);
    await app.get(MongoConnection).run(async (db, client, signal, maxTimeMS) => {
      await inquiryScopeOwner!.initialize(db, signal, maxTimeMS);
      await inquiryScopeOwner!.seedJournalBaseline(db, client, signal, baseline);
    });
    configureMongoHttp(app, env);
    await app.listen(0, "127.0.0.1");
    const address = app.getHttpServer().address();
    if (!address || typeof address === "string") throw new Error("Unexpected HTTP address");
    const base = `http://127.0.0.1:${address.port}/api/v1`;
    config.origins.push(`http://127.0.0.1:${address.port}`);
    env.corsOrigins.push(`http://127.0.0.1:${address.port}`);
    let cookie = "";
    let csrf = "";
    async function call(path: string, method = "GET", data?: object, extraCookie = "") {
      const response = await fetch(base + path, {
        method, headers: {
          Origin: origin, ...(method !== "GET" ? { "Content-Type": "application/json",
            "X-CSRF-Token": csrf } : {}),
          ...(cookie || extraCookie ? { Cookie: [cookie, extraCookie].filter(Boolean).join("; ") } : {}),
        }, body: data ? JSON.stringify(data) : method === "GET" ? undefined : "{}",
      });
      const nextCookie = response.headers.get("set-cookie")?.split(";")[0];
      if (nextCookie?.startsWith("voic_session=")) cookie = nextCookie;
      return { response, json: await response.json() as Record<string, any>, nextCookie };
    }
    const anonymous = await call("/auth/session");
    assert.equal(anonymous.response.status, 200);
    csrf = anonymous.json.csrfToken;
    assert.match(csrf, /^[a-f0-9]{64}$/);
    const rejectedCsrf = await fetch(base + "/auth/login", {
      method: "POST", headers: { Origin: origin, Cookie: cookie,
        "Content-Type": "application/json", "X-CSRF-Token": "0".repeat(64) },
      body: JSON.stringify({ email: "nobody@example.test", password: "anything" }),
    });
    assert.equal(rejectedCsrf.status, 403);
    const email = `auth-${run}@example.test`;
    const password = "A long test password 2026";
    const registered = await call("/auth/register", "POST", {
      name: "Run customer", kind: "individual", country: "PS", email,
      password, lang: "en", returnTo: "/account",
    });
    assert.equal(registered.response.status, 201);
    assert.equal(registered.json.accepted, true);
    assert.equal(deliveries.length, 1);
    const status = await call("/auth/email-code/status", "POST",
      { challengeId: registered.json.challengeId });
    assert.equal(status.response.status, 201);
    assert.equal(status.json.challengeId, registered.json.challengeId);
    await connection.db!.collection(names.limits).updateOne({},
      { $set: { nextSendAt: new Date(0) } });
    const resent = await call("/auth/email-code/resend", "POST",
      { challengeId: registered.json.challengeId });
    assert.equal(resent.response.status, 201);
    assert.notEqual(resent.json.challengeId, registered.json.challengeId);
    assert.equal(deliveries.length, 2);
    const superseded = await call("/auth/verification/confirm", "POST",
      { challengeId: registered.json.challengeId, code: deliveries[0]!.code });
    assert.equal(superseded.response.status, 400);
    assert.equal(superseded.json.code, "EMAIL_CODE_SUPERSEDED");
    const confirmed = await call("/auth/verification/confirm", "POST",
      { challengeId: resent.json.challengeId, code: deliveries[1]!.code });
    assert.equal(confirmed.response.status, 201);
    assert.equal(confirmed.json.ok, true);
    const login = await call("/auth/login", "POST", { email, password });
    assert.equal(login.response.status, 201);
    csrf = login.json.csrfToken;
    assert.equal(login.json.user.emailVerified, true);
    assert.equal((await call("/staff/access")).response.status, 403);
    const profile = await call("/account/profile");
    assert.equal(profile.response.status, 200);
    assert.equal(profile.json.name, "Run customer");
    const changed = await call("/account/profile", "PATCH", {
      name: "Updated customer", kind: "company", company: "Run company",
      country: "PS", phone: "123",
    });
    assert.equal(changed.response.status, 200);
    assert.equal(changed.json.company, "Run company");
    const creationKey = randomUUID();
    const createdInquiry = await call("/account/inquiries", "POST",
      { creationKey, lang: "en" });
    assert.equal(createdInquiry.response.status, 201);
    const inquiryId = createdInquiry.json.id;
    assert.equal(createdInquiry.json.status, "draft");
    const repeatedCreate = await call("/account/inquiries", "POST", { creationKey, lang: "en" });
    assert.equal(repeatedCreate.response.status, 201);
    assert.equal(repeatedCreate.json.id, inquiryId);
    const inquiryCounts = await call("/account/inquiries/counts");
    assert.equal(inquiryCounts.response.status, 200);
    assert.deepEqual(inquiryCounts.json, { draft: 1, submitted: 0, total: 1 });
    const inquiryList = await call("/account/inquiries?status=draft&page=1&pageSize=10");
    assert.equal(inquiryList.response.status, 200);
    assert.equal(inquiryList.json.items[0].id, inquiryId);
    const inquiryDetail = await call(`/account/inquiries/${inquiryId}`);
    assert.equal(inquiryDetail.response.status, 200);
    assert.equal(inquiryDetail.json.revision, 1);
    const saveInput = {
      revision: 1, lang: "en",
      fields: { kind: "company", name: "Run customer", company: "Run company",
        destination: "PS", phone: "123", notes: "" },
      items: [{ productId: "ghazal", packageId: null, quantity: 2,
        unit: "kg", requirements: "Run fixture" }],
    };
    const competingInput = { ...saveInput, fields: { ...saveInput.fields, notes: "Conflicting save" } };
    const [firstSave, competingSave] = await Promise.all([
      call(`/account/inquiries/${inquiryId}`, "PATCH", saveInput),
      call(`/account/inquiries/${inquiryId}`, "PATCH", competingInput),
    ]);
    assert.deepEqual([firstSave.response.status, competingSave.response.status].sort(), [200, 409]);
    const savedInquiry = firstSave.response.status === 200 ? firstSave : competingSave;
    const winningInput = firstSave.response.status === 200 ? saveInput : competingInput;
    assert.equal(savedInquiry.json.revision, 2);
    assert.equal(savedInquiry.json.items[0].productId, "ghazal");
    const repeatedSave = await call(`/account/inquiries/${inquiryId}`, "PATCH", winningInput);
    assert.equal(repeatedSave.response.status, 200);
    assert.equal(repeatedSave.json.revision, 2);
    const submitKey = randomUUID();
    const submitted = await call(`/account/inquiries/${inquiryId}/submit`, "POST",
      { key: submitKey, revision: 2 });
    assert.equal(submitted.response.status, 201);
    assert.equal(submitted.json.status, "submitted");
    assert.equal(submitted.json.items[0].snapshot.name.length > 0, true);
    const repeatedSubmit = await call(`/account/inquiries/${inquiryId}/submit`, "POST",
      { key: submitKey, revision: 2 });
    assert.equal(repeatedSubmit.response.status, 201);
    assert.equal(repeatedSubmit.json.revision, submitted.json.revision);
    const fence = await app.get(MongoEditorialStore).freezeWrites();
    assert.equal(fence.state, "frozen");
    assert.equal(fence.sequence, 3);
    assert.equal(await connection.db!.collection(journalNames(inquiryScope).journal).countDocuments(), 3);
    const afterFreeze = await call("/account/inquiries", "POST",
      { creationKey: randomUUID(), lang: "en" });
    assert.equal(afterFreeze.response.status, 503);
    const logout = await call("/auth/logout", "POST");
    assert.equal(logout.response.status, 201);
    const afterLogout = await call("/auth/session");
    assert.equal(afterLogout.json.user, null);
    csrf = afterLogout.json.csrfToken;
    const forgot = await call("/auth/password/forgot", "POST", { email, lang: "en" });
    assert.equal(forgot.response.status, 201);
    assert.equal(deliveries.length, 3);
    const grant = await call("/auth/password/code", "POST",
      { challengeId: forgot.json.challengeId, code: deliveries[2]!.code });
    assert.equal(grant.response.status, 201);
    assert.equal(grant.json.ok, true);
    const newPassword = "Another long test password 2026";
    const reset = await call("/auth/password/reset", "POST", { password: newPassword },
      grant.nextCookie ?? "");
    assert.equal(reset.response.status, 201);
    const loggedIn = await call("/auth/login", "POST", { email, password: newPassword });
    assert.equal(loggedIn.response.status, 201);
    assert.equal(loggedIn.json.user.name, "Updated customer");
    csrf = loggedIn.json.csrfToken;
    const staffId = randomUUID();
    const staffEmail = `staff-${run}@example.test`;
    const staffPassword = "Staff fixture password 2026";
    await connection.db!.collection(names.users).insertOne({
      id: staffId, email: staffEmail,
      passwordHash: await argon2.hash(staffPassword, passwordOptions),
      role: "administrator", kind: "individual", name: "Run administrator",
      company: null, country: "PS", phone: null, emailVerifiedAt: new Date(),
      securityVersion: 0, createdAt: new Date(), suspendedAt: null, staffRevision: 0,
    });
    const staffLogin = await call("/auth/login", "POST", { email: staffEmail, password: staffPassword });
    assert.equal(staffLogin.response.status, 201);
    assert.equal(staffLogin.json.staffAuth, "enroll");
    csrf = staffLogin.json.csrfToken;
    assert.equal((await call("/staff/access")).response.status, 403);
    const enrollment = await call("/staff-security/enrollment", "POST",
      { password: staffPassword });
    assert.equal(enrollment.response.status, 201);
    assert.match(enrollment.json.qr, /^data:image\/png;base64,/);
    const code = await generate({ strategy: "totp", secret: enrollment.json.secret });
    const confirmedMfa = await call("/staff-security/enrollment/confirm", "POST", { code });
    assert.equal(confirmedMfa.response.status, 201);
    assert.equal(confirmedMfa.json.session.staffAuth, "complete");
    csrf = confirmedMfa.json.session.csrfToken;
    assert.equal((await call("/staff/access")).response.status, 200);
    const mfaStatus = await call("/staff-security/status");
    assert.equal(mfaStatus.json.enrolled, true);
    assert.equal(mfaStatus.json.restricted, false);
    const reauth = await call("/staff-security/reauthenticate", "POST", {
      password: staffPassword, recoveryCode: confirmedMfa.json.recoveryCodes[0],
    });
    assert.equal(reauth.response.status, 201);
    csrf = reauth.json.session.csrfToken;
    const regenerated = await call("/staff-security/recovery-codes", "POST", {
      password: staffPassword, recoveryCode: confirmedMfa.json.recoveryCodes[1],
    });
    assert.equal(regenerated.response.status, 201);
    assert.equal(regenerated.json.recoveryCodes.length, 10);
    const { chromium } = createRequire(resolve("../frontend/package.json"))("@playwright/test");
    const browser = await chromium.launch({ channel: "chrome", headless: true });
    try {
      for (const lang of ["en", "ar"] as const) {
        const context = await browser.newContext({ viewport: { width: 390, height: 900 } });
        try {
          const page = await context.newPage();
          page.setDefaultTimeout(15_000);
          const t = (en: string, ar: string) => lang === "en" ? en : ar;
          const browserEmail = `browser-${lang}-${run}@example.test`;
          const deliveryIndex: number = deliveries.length;
          await page.goto(`http://127.0.0.1:${address.port}/register?lang=${lang}`);
          assert.equal(await page.locator("html").getAttribute("dir"), lang === "ar" ? "rtl" : "ltr");
          await page.getByLabel(t("Full name", "الاسم الكامل"), { exact: true }).fill("Browser customer");
          await page.getByLabel(t("Country", "الدولة"), { exact: true }).fill("Palestine");
          await page.getByLabel(t("Email", "البريد الإلكتروني"), { exact: true }).fill(browserEmail);
          await page.getByLabel(t("Password", "كلمة المرور"), { exact: true }).fill(password);
          await page.getByLabel(t("Confirm password", "تأكيد كلمة المرور"), { exact: true }).fill(password);
          await page.getByRole("button", { name: t("Create account", "إنشاء الحساب"), exact: true }).click();
          await page.waitForURL(/verify-email/);
          assert.equal(deliveries.length, deliveryIndex + 1);
          await page.locator(".email-code-input").fill(deliveries[deliveryIndex]!.code);
          await page.getByRole("button", { name: t("Confirm email", "تأكيد البريد الإلكتروني"), exact: true }).click();
          await page.getByRole("heading", { name: t("Email verified", "تم تأكيد البريد الإلكتروني"), exact: true }).waitFor();
          await page.getByRole("link", { name: t("Continue", "متابعة"), exact: true }).click();
          await page.waitForURL(/login/);
          await page.getByLabel(t("Email", "البريد الإلكتروني"), { exact: true }).fill(browserEmail);
          await page.getByLabel(t("Password", "كلمة المرور"), { exact: true }).fill(password);
          await page.getByRole("button", { name: t("Sign in", "تسجيل الدخول"), exact: true }).click();
          await page.waitForURL((url: URL) => url.pathname.startsWith("/account"));
          await page.goto(`http://127.0.0.1:${address.port}/account/inquiries?lang=${lang}`);
          await page.getByRole("heading", { name: t("My inquiries", "استفساراتي"), exact: true }).waitFor();
          await page.getByText(t("No inquiries match this search.", "لا توجد استفسارات تطابق البحث."),
            { exact: true }).waitFor();
          await page.getByRole("button", { name: t("Log out", "تسجيل الخروج"), exact: true }).click();
          await page.waitForURL(/login/);
        } finally { await context.close(); }
      }
      const staffContext = await browser.newContext({ viewport: { width: 390, height: 900 } });
      try {
        const page = await staffContext.newPage();
        page.setDefaultTimeout(15_000);
        await page.goto(`http://127.0.0.1:${address.port}/login?lang=en`);
        await page.getByLabel("Email", { exact: true }).fill(staffEmail);
        await page.getByLabel("Password", { exact: true }).fill(staffPassword);
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        await page.waitForURL(/staff\/security/);
        await page.getByLabel("Use a recovery code instead").check();
        await page.getByLabel("Recovery code", { exact: true })
          .fill(regenerated.json.recoveryCodes[0]);
        await page.getByRole("button", { name: "Confirm", exact: true }).click();
        await page.getByRole("link", { name: "Staff workspace", exact: true }).waitFor();
      } finally { await staffContext.close(); }
    } finally { await browser.close(); }
    assert.equal(await connection.db!.collection(names.users).countDocuments({ email }), 1);
  } finally {
    try {
      if (inquiryScopeOwner) {
        const owned = await app.get(MongoConnection).run((db, _client, signal) =>
          inquiryScopeOwner!.existing(db, signal));
        for (const name of [...owned].reverse()) await connection.db!.dropCollection(name);
      }
      for (const name of created.reverse()) await connection.db!.dropCollection(name);
    } finally { await app.close(); }
  }
});
