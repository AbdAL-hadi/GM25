import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import mongoose from "mongoose";
import * as argon2 from "argon2";
import { generate } from "otplib";
import { Test } from "@nestjs/testing";
import { ENVIRONMENT } from "../src/config/configuration.module.js";
import { authSessionSchema, authUserSchema } from "../src/auth/mongo-identity.schemas.js";
import { hashToken, passwordOptions } from "../src/auth/auth.shared.js";
import { MongoMfaCoreModule, MongoMfaStore } from "../src/security/mongo-mfa.store.js";
import {
  operationalRateLimitSchema, staffAuditSchema, staffFactorSchema, staffRecoverySchema,
} from "../src/security/mongo-security.schemas.js";
import { operationalDefinition } from "../src/database/mongodb/operational-schema.js";
import { loadMongoEnvironment, testMongoSettings } from "../src/database/mongodb/settings.js";

test("Mongo MFA enrollment, TOTP replay protection and single-use recovery are transactional", async () => {
  const settings = testMongoSettings(loadMongoEnvironment());
  const run = randomBytes(8).toString("hex");
  const names = Object.fromEntries(["users", "sessions", "factors", "recovery", "audit", "limits"]
    .map((kind) => [kind, `${kind}_mfa_it_${run}`])) as {
      users: string; sessions: string; factors: string; recovery: string; audit: string; limits: string;
    };
  const connection = await mongoose.createConnection(settings.uri, {
    autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: settings.timeoutMs,
    connectTimeoutMS: settings.timeoutMs, socketTimeoutMS: settings.timeoutMs,
  }).asPromise();
  const db = connection.db!;
  const created: string[] = [];
  try {
    const schemas = [authUserSchema, authSessionSchema, staffFactorSchema, staffRecoverySchema,
      staffAuditSchema, operationalRateLimitSchema];
    for (const [index, name] of Object.values(names).entries()) {
      assert.equal(await db.listCollections({ name }).hasNext(), false);
      const definition = operationalDefinition(name, schemas[index]!);
      await db.createCollection(name, {
        validator: definition.validator, validationLevel: "strict", validationAction: "error",
      });
      created.push(name);
      for (const item of definition.indexes) await db.collection(name).createIndex(item.keys, item.options);
    }
    const id = randomUUID();
    const password = "verified staff fixture password";
    await db.collection(names.users).insertOne({
      id, email: `staff-${run}@example.test`,
      passwordHash: await argon2.hash(password, passwordOptions),
      role: "administrator", kind: "individual", name: "Test Staff",
      company: null, country: "PS", phone: null, emailVerifiedAt: new Date(),
      securityVersion: 0, createdAt: new Date(), suspendedAt: null, staffRevision: 0,
    });
    const oldToken = hashToken(randomBytes(32).toString("hex"));
    const session = (tokenHash: string, securityVersion: number) => ({
      tokenHash, userId: id, securityVersion, expiresAt: new Date(Date.now() + 300_000),
      assurance: "password", authenticatedAt: new Date(), mfaAt: null, attempts: 0,
    });
    await db.collection(names.sessions).insertOne(session(oldToken, 0));
    const store = new MongoMfaStore(connection, randomBytes(32), names);
    const enrollment = await store.begin(id, oldToken, password);
    assert.ok(enrollment.qr.startsWith("data:image/png;base64,"));
    const code = await generate({ strategy: "totp", secret: enrollment.secret });
    const confirmation = await store.confirm(id, oldToken, code);
    assert.equal(confirmation.recoveryCodes.length, 10);
    assert.equal(confirmation.session.assurance, "mfa");
    assert.equal((await db.collection(names.users).findOne({ id }))?.securityVersion, 1);
    assert.equal(await db.collection(names.sessions).countDocuments({ tokenHash: oldToken }), 0);
    await assert.rejects(store.confirm(id, oldToken, code));
    const passwordSession = hashToken(randomBytes(32).toString("hex"));
    await db.collection(names.sessions).insertOne(session(passwordSession, 1));
    await assert.rejects(store.challenge(id, passwordSession, { code }));
    const recovery = await store.challenge(id, passwordSession,
      { recoveryCode: confirmation.recoveryCodes[0] });
    assert.equal(recovery.session.assurance, "mfa");
    assert.equal((await store.status(id, recovery.session.tokenHash)).enrolled, true);
    assert.equal((await store.status(id, recovery.session.tokenHash)).restricted, false);
    const reauthenticated = await store.sensitive(id, recovery.session.tokenHash,
      password, { recoveryCode: confirmation.recoveryCodes[1] }, "reauthenticate");
    assert.equal(reauthenticated.session.securityVersion, 1);
    assert.equal(await db.collection(names.sessions).countDocuments({
      tokenHash: recovery.session.tokenHash }), 0);
    const regenerated = await store.sensitive(id, reauthenticated.session.tokenHash,
      password, { recoveryCode: confirmation.recoveryCodes[2] }, "recovery");
    assert.equal(regenerated.recoveryCodes?.length, 10);
    assert.equal(regenerated.session.securityVersion, 2);
    await assert.rejects(store.sensitive(id, regenerated.session.tokenHash, password,
      { recoveryCode: confirmation.recoveryCodes[3] }, "reauthenticate"));
    const newPassword = "new verified staff password";
    const passwordChanged = await store.sensitive(id, regenerated.session.tokenHash, password,
      { recoveryCode: regenerated.recoveryCodes![0] }, "password", newPassword);
    assert.equal(passwordChanged.session.securityVersion, 3);
    assert.ok(await argon2.verify(String((await db.collection(names.users).findOne({ id }))?.passwordHash),
      newPassword));
    assert.equal(await db.collection(names.recovery).countDocuments({
      userId: id, hash: hashToken(confirmation.recoveryCodes[0]!), consumedAt: null,
    }), 0);
    const nextSession = hashToken(randomBytes(32).toString("hex"));
    await db.collection(names.sessions).insertOne(session(nextSession, 3));
    await assert.rejects(store.challenge(id, nextSession,
      { recoveryCode: confirmation.recoveryCodes[0] }));
    const audit = await db.collection(names.audit).find({}).toArray();
    assert.ok(audit.length >= 4);
    assert.equal(JSON.stringify(audit).includes(enrollment.secret), false);
    assert.equal(JSON.stringify(audit).includes(password), false);
  } finally {
    try {
      for (const name of created.reverse()) await db.dropCollection(name);
    } finally {
      await connection.close();
    }
  }
});

test("Nest resolves the Mongo MFA store without SQL providers", async () => {
  const settings = testMongoSettings(loadMongoEnvironment());
  const module = await Test.createTestingModule({ imports: [MongoMfaCoreModule] })
    .overrideProvider(ENVIRONMENT).useValue({ nodeEnv: "test", mongo: settings }).compile();
  try {
    assert.ok(module.get(MongoMfaStore));
  } finally {
    await module.close();
  }
});
