import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import mongoose from "mongoose";
import * as argon2 from "argon2";
import { Test } from "@nestjs/testing";
import { ENVIRONMENT } from "../src/config/configuration.module.js";
import {
  authSessionSchema, authUserSchema, emailCodeChallengeSchema,
  emailCodeLimitSchema, passwordResetGrantSchema,
} from "../src/auth/mongo-identity.schemas.js";
import { MongoEmailCodeCoreModule, MongoEmailCodeStore } from "../src/auth/mongo-email-code.store.js";
import { hashToken, passwordOptions } from "../src/auth/auth.shared.js";
import { operationalRateLimitSchema } from "../src/security/mongo-security.schemas.js";
import { operationalDefinition } from "../src/database/mongodb/operational-schema.js";
import { loadMongoEnvironment, testMongoSettings } from "../src/database/mongodb/settings.js";

test("Mongo email codes reserve, deliver, redeem once and preserve verification state", async () => {
  const settings = testMongoSettings(loadMongoEnvironment());
  const run = randomBytes(8).toString("hex");
  const suffix = (kind: string) => `${kind}_codes_it_${run}`;
  const names = {
    users: suffix("users"), sessions: suffix("sessions"), limits: suffix("limits"),
    codes: suffix("codes"), grants: suffix("grants"), rateLimits: suffix("rate"),
  };
  const connection = await mongoose.createConnection(settings.uri, {
    autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: settings.timeoutMs,
    connectTimeoutMS: settings.timeoutMs, socketTimeoutMS: settings.timeoutMs,
  }).asPromise();
  const db = connection.db!;
  const created: string[] = [];
  try {
    const schemas = [
      authUserSchema, authSessionSchema, emailCodeLimitSchema, emailCodeChallengeSchema,
      passwordResetGrantSchema, operationalRateLimitSchema,
    ];
    for (const [index, name] of Object.values(names).entries()) {
      assert.equal(await db.listCollections({ name }).hasNext(), false);
      const definition = operationalDefinition(name, schemas[index]!);
      await db.createCollection(name, {
        validator: definition.validator, validationLevel: "strict", validationAction: "error",
      });
      created.push(name);
      for (const item of definition.indexes) await db.collection(name).createIndex(item.keys, item.options);
    }
    const email = `email-${run}@example.test`;
    const id = randomUUID();
    await db.collection(names.users).insertOne({
      id, email, passwordHash: await argon2.hash("example valid password", passwordOptions),
      role: "customer", kind: "individual", name: "Email fixture", company: null,
      country: "PS", phone: null, emailVerifiedAt: null, securityVersion: 0,
      createdAt: new Date(), suspendedAt: null, staffRevision: 0,
    });
    const sessionHash = hashToken(randomBytes(32).toString("hex"));
    await db.collection(names.sessions).insertOne({
      tokenHash: sessionHash, userId: null, securityVersion: 0,
      expiresAt: new Date(Date.now() + 60_000), assurance: "anonymous",
      authenticatedAt: null, mfaAt: null, attempts: 0,
    });
    const deliveries: { code: string; purpose: string }[] = [];
    const codes = new MongoEmailCodeStore(connection, randomBytes(32), async (_to, purpose, code) => {
      deliveries.push({ purpose, code });
    }, names);
    const issued = await codes.issue(email, "verify", sessionHash, "192.0.2.20", "ar", "/account");
    assert.equal(issued.accepted, true);
    assert.equal(issued.recipient.includes(email), false);
    assert.equal((await codes.status(sessionHash, issued.challengeId)).challengeId, issued.challengeId);
    assert.equal(deliveries.length, 1);
    await assert.rejects(codes.redeem(issued.challengeId, "99999999", "verify", sessionHash, "192.0.2.20"));
    const redemption = await Promise.allSettled([
      codes.redeem(issued.challengeId, deliveries[0]!.code, "verify", sessionHash, "192.0.2.20"),
      codes.redeem(issued.challengeId, deliveries[0]!.code, "verify", sessionHash, "192.0.2.20"),
    ]);
    assert.equal(redemption.filter((result) => result.status === "fulfilled").length, 1);
    const verified = redemption.find((result) => result.status === "fulfilled") as PromiseFulfilledResult<{ returnTo?: string }>;
    assert.equal(verified.value.returnTo, "/account");
    assert.ok((await db.collection(names.users).findOne({ id }))?.emailVerifiedAt instanceof Date);
    await assert.rejects(codes.redeem(issued.challengeId, deliveries[0]!.code, "verify", sessionHash, "192.0.2.20"));
    const reset = await codes.issue(email, "reset", sessionHash, "192.0.2.20", "en", "/account/security");
    const result = await codes.redeem(reset.challengeId, deliveries[1]!.code, "reset", sessionHash, "192.0.2.20");
    assert.match(String(result.authorization), /^[a-f0-9]{64}$/);
    assert.equal(await db.collection(names.grants).countDocuments({ userId: id }), 1);
    await codes.reset(String(result.authorization), sessionHash, "192.0.2.20",
      () => argon2.hash("new valid password for reset", passwordOptions));
    assert.ok(await argon2.verify(String((await db.collection(names.users).findOne({ id }))?.passwordHash),
      "new valid password for reset"));
    assert.equal((await db.collection(names.users).findOne({ id }))?.securityVersion, 1);
    await assert.rejects(codes.reset(String(result.authorization), sessionHash, "192.0.2.20",
      () => argon2.hash("another valid password", passwordOptions)));
    const unknown = await codes.issue(`missing-${run}@example.test`, "verify", sessionHash, "192.0.2.20");
    assert.equal(unknown.accepted, true);
    assert.equal(deliveries.length, 2);
  } finally {
    try {
      for (const name of created.reverse()) await db.dropCollection(name);
    } finally {
      await connection.close();
    }
  }
});

test("Nest resolves MongoDB email-code providers without SQL or outbound mail", async () => {
  const settings = testMongoSettings(loadMongoEnvironment());
  const module = await Test.createTestingModule({ imports: [MongoEmailCodeCoreModule] })
    .overrideProvider(ENVIRONMENT).useValue({
      nodeEnv: "test", corsOrigins: ["http://127.0.0.1:8443"], mongo: settings,
    }).compile();
  try {
    assert.ok(module.get(MongoEmailCodeStore));
  } finally {
    await module.close();
  }
});
