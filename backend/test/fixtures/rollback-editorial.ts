import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { hash } from "argon2";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { generate } from "otplib";
import sharp from "sharp";
import type { DataSource } from "typeorm";
import { AppModule } from "../../src/app.module.js";
import { AuthUser } from "../../src/auth/auth.entities.js";
import { passwordOptions } from "../../src/auth/auth.service.js";
import {
  CatalogPackage,
  CatalogProduct,
  CatalogTerm,
  CatalogTranslation,
} from "../../src/catalog/catalog.entities.js";
import { loadEnvironment, type Environment } from "../../src/config/environment.js";
import {
  ContentDocument,
  ContentMedia,
  ContentMediaUsage,
  ContentRevision,
  EditorialEvent,
} from "../../src/content/content.entities.js";
import type { HistoryRows } from "../../src/content/history-data.js";
import { configureHttp } from "../../src/http/configure-http.js";
import {
  CustomerInquiry,
  InquiryHistory,
  InquiryLine,
} from "../../src/inquiries/inquiry.entities.js";

export function useRollbackEnvironment(env: Environment, runId: string) {
  const original = { ...process.env };
  Object.assign(process.env, {
    NODE_ENV: "test",
    HOST: "127.0.0.1",
    PORT: "3000",
    CORS_ORIGINS: fixtureOrigin,
    DB_HOST: env.dbHost,
    DB_PORT: String(env.dbPort),
    DB_DATABASE: env.dbDatabase,
    DB_USERNAME: env.dbUsername,
    DB_PASSWORD: env.dbPassword,
    DB_TIMEOUT_MS: "5000",
    DB_TLS: "false",
    DB_TLS_CA_FILE: "",
    TRUST_PROXY: "",
    APP_URL: fixtureOrigin,
    MAIL_MODE: "capture",
    MAIL_CAPTURE_NAME: `rollback-${runId}`,
    STAFF_INQUIRY_WRITES: "true",
    MFA_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    EMAIL_CODE_HMAC_KEY: randomBytes(32).toString("base64"),
    MONGODB_ENABLED: "false",
    MEDIA_TEST_NAME: `rollback-${runId}-before`,
    MEDIA_ROOT: "",
  });
  return () => {
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
  };
}

const fixtureOrigin = "http://127.0.0.1:24437";

export async function startRollbackHttp() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: false,
    abortOnError: false,
    bodyParser: false,
  });
  try {
    configureHttp(app, loadEnvironment());
    await app.listen(0, "127.0.0.1");
    const url = `${await app.getUrl()}/api/v1`;
    return { app, url };
  } catch (error) {
    await app.close();
    throw error;
  }
}

export async function seedRollbackContent(source: DataSource, original: HistoryRows) {
  assert.equal(original.events.length, 0);
  assert.ok(original.revisions.every((row) => row.actorId === null));
  assert.equal(
    original.inquiries.length + original.lines.length + original.inquiryHistory.length,
    0,
  );
  await source.transaction(async (m) => {
    for (const term of original.terms) await m.insert(CatalogTerm, term);
    for (const { translations, ...product } of original.products) {
      await m.insert(CatalogProduct, product);
      for (const locale of ["ar", "en"] as const)
        if (translations[locale])
          await m.insert(CatalogTranslation, {
            productId: product.id,
            locale,
            ...translations[locale],
          });
    }
    for (const pack of original.packages)
      await m.insert(CatalogPackage, { ...pack, amount: pack.amount?.toString() ?? null });
    for (const document of original.documents) await m.insert(ContentDocument, document);
    for (const revision of original.revisions) await m.insert(ContentRevision, revision);
    for (const item of original.media) await m.insert(ContentMedia, item);
    for (const ref of original.usage) await m.insert(ContentMediaUsage, ref);
  });
  const password = `Fixture-${randomBytes(24).toString("hex")}`;
  const email = "rollback-staff@example.test";
  const id = randomUUID(),
    customerId = randomUUID(),
    verified = new Date();
  const passwordHash = await hash(password, passwordOptions);
  for (const [userId, address, role] of [
    [id, email, "administrator"],
    [customerId, "rollback-customer@example.test", "customer"],
  ] as const)
    await source.manager.insert(AuthUser, {
      id: userId,
      email: address,
      passwordHash,
      role,
      name: "Isolated rollback fixture",
      kind: "individual",
      country: "PS",
      company: null,
      phone: null,
      emailVerifiedAt: verified,
      createdAt: verified,
      securityVersion: 0,
      suspendedAt: null,
      staffRevision: 0,
    });
  return {
    email,
    password,
    customerId,
    actor: { id, role: "administrator" as const, emailVerifiedAt: verified },
  };
}

export function rollbackClient(base: string) {
  let cookie = "",
    csrf = "";
  const call = async (route: string, body?: object, status = body ? 201 : 200) => {
    const response = await fetch(base + route, {
      method: body ? "POST" : "GET",
      headers: {
        Origin: fixtureOrigin,
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body ? { "Content-Type": "application/json", "X-CSRF-Token": csrf } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(12000),
    });
    const nextCookie = response.headers.get("set-cookie");
    if (nextCookie) cookie = nextCookie.split(";")[0]!;
    assert.equal(response.status, status, `Unexpected HTTP status on fixture route ${route}`);
    if (!response.headers.get("content-type")?.includes("json"))
      return Buffer.from(await response.arrayBuffer());
    const payload = (await response.json()) as any;
    csrf = payload.csrfToken || payload.session?.csrfToken || csrf;
    return payload;
  };
  return {
    call,
    moveTo(url: string) {
      base = url;
    },
    async login(email: string, password: string) {
      await call("/auth/session");
      await call("/auth/login", { email, password });
      let session = await call("/auth/session");
      if (session.staffAuth === "enroll") {
        const response = await call("/staff-security/enrollment", { password });
        const code = await generate({
          strategy: "totp",
          secret: response.secret,
          algorithm: "sha1",
          digits: 6,
          period: 30,
        });
        session = (await call("/staff-security/enrollment/confirm", { code })).session;
      }
      assert.equal(session.staffAuth, "complete");
    },
  };
}

export async function uploadFixture(client: ReturnType<typeof rollbackClient>, color: string) {
  const png = await sharp({ create: { width: 20, height: 20, channels: 3, background: color } })
    .png()
    .toBuffer();
  const payload = {
    key: randomUUID(),
    filename: "fixture.png",
    data: png.toString("base64"),
    altAr: "وسيط اختبار",
    altEn: "Rollback fixture",
  };
  const media = (await client.call("/staff/content/media/upload", payload)) as ContentMedia;
  const duplicate = (await client.call("/staff/content/media/upload", payload)) as ContentMedia;
  assert.equal(duplicate.id, media.id);
  const bytes = (await client.call(`/staff/content/media/${media.id}/preview`)) as Buffer;
  assert.ok(Buffer.isBuffer(bytes) && bytes.subarray(8, 12).toString() === "WEBP");
  return { media, bytes, key: payload.key };
}

export async function seedRollbackInquiry(
  source: DataSource,
  customerId: string,
  original: HistoryRows,
  mediaUrl: string,
) {
  const pack = original.packages.find((row) => row.published && row.amount !== null)!;
  const id = randomUUID(),
    now = new Date();
  await source.transaction(async (m) => {
    await m.insert(CustomerInquiry, {
      id,
      userId: customerId,
      creationKey: randomUUID(),
      reference: `RB-${id.replaceAll("-", "").slice(0, 20)}`,
      status: "submitted",
      revision: 3,
      lang: "en",
      fields: {
        kind: "individual",
        name: "Fixture",
        company: "",
        destination: "PS",
        phone: "",
        notes: "",
      },
      contactEmail: "rollback-customer@example.test",
      submissionKey: randomUUID(),
      submittedRevision: 2,
      createdAt: now,
      updatedAt: now,
      submittedAt: now,
    });
    await m.insert(InquiryLine, {
      id: randomUUID(),
      inquiryId: id,
      position: 0,
      productId: pack.productId,
      packageId: pack.id,
      quantity: "1.000",
      unit: "packages",
      requirements: "Fixture",
      snapshot: {
        name: "Fixture product",
        description: `Reference ${mediaUrl}`,
        package: pack.sizeEn,
      },
    });
    await m.insert(InquiryHistory, {
      id: randomUUID(),
      inquiryId: id,
      status: "submitted",
      occurredAt: now,
    });
  });
  return id;
}
