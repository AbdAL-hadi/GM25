import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import mongoose from "mongoose";
import {
  authActionTokenSchema, authSessionSchema, authUserSchema,
  emailCodeChallengeSchema, passwordResetGrantSchema,
} from "../src/auth/mongo-identity.schemas.js";
import { MongoIdentityStore, type MongoActionToken, type MongoSession, type MongoUser } from "../src/auth/mongo-identity.store.js";
import { operationalRateLimitSchema } from "../src/security/mongo-security.schemas.js";
import { operationalDefinition } from "../src/database/mongodb/operational-schema.js";
import { loadMongoEnvironment, testMongoSettings } from "../src/database/mongodb/settings.js";

test("MongoDB identity store verifies Argon2, persists sessions and revokes on password change", async () => {
  const settings = testMongoSettings(loadMongoEnvironment());
  const run = randomBytes(8).toString("hex");
  const names = ["users", "sessions", "tokens", "limits", "grants", "codes"]
    .map((kind) => `${kind}_identity_it_${run}`);
  const connection = await mongoose.createConnection(settings.uri, {
    autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: settings.timeoutMs,
    connectTimeoutMS: settings.timeoutMs, socketTimeoutMS: settings.timeoutMs,
  }).asPromise();
  const created: string[] = [];
  try {
    const schemas = [authUserSchema, authSessionSchema, authActionTokenSchema,
      operationalRateLimitSchema, passwordResetGrantSchema, emailCodeChallengeSchema];
    for (let i = 0; i < names.length; i++) {
      const name = names[i]!;
      assert.equal(await connection.db!.listCollections({ name }).hasNext(), false);
      const definition = operationalDefinition(name, schemas[i]!);
      await connection.db!.createCollection(name, {
        validator: definition.validator, validationAction: "error", validationLevel: "strict",
      });
      created.push(name);
      for (const index of definition.indexes) await connection.db!.collection(name).createIndex(index.keys, index.options);
    }
    const users = connection.model<MongoUser>(`User_${run}`, authUserSchema.clone(), names[0]);
    const sessions = connection.model<MongoSession>(`Session_${run}`, authSessionSchema.clone(), names[1]);
    const tokens = connection.model<MongoActionToken>(`Token_${run}`, authActionTokenSchema.clone(), names[2]);
    const store = new MongoIdentityStore(connection, users, sessions, tokens, names[3],
      { grants: names[4]!, codes: names[5]! });
    const password = "correct 15+ character password";
    const account = await store.createCustomer({
      email: `person-${run}@example.test`, password, kind: "individual", name: "Test Person", country: "PS",
    }, "192.0.2.10");
    assert.match(account.id, /^[a-f0-9-]{36}$/);
    await assert.rejects(store.login(account.email, "wrong password", "192.0.2.10"),
      (error: unknown) => !!error && typeof error === "object" && "getStatus" in error &&
        typeof error.getStatus === "function" && error.getStatus() === 401);
    const logged = await store.login(account.email.toUpperCase(), password, "192.0.2.10");
    await connection.db!.collection(names[4]!).insertOne({
      tokenHash: randomBytes(32).toString("hex"), userId: account.id,
      sessionHash: logged.session.tokenHash, securityVersion: 0,
      expiresAt: new Date(Date.now() + 60_000), consumedAt: null,
    });
    await connection.db!.collection(names[5]!).insertOne({
      id: randomBytes(32).toString("hex"), bucket: randomBytes(32).toString("hex"),
      userId: account.id, purpose: "reset", sessionHash: logged.session.tokenHash,
      securityVersion: 0, verifier: randomBytes(32).toString("hex"), state: "active",
      failures: 0, expiresAt: new Date(Date.now() + 60_000),
      recipient: "p***@example.test", lang: "en", returnTo: "/account",
    });
    assert.equal(logged.user?.id, account.id);
    assert.equal(logged.session.assurance, "password");
    assert.equal((await store.resolve(logged.token))?.user?.id, account.id);
    const next = ["new 15+ character password A", "new 15+ character password B"];
    const attempts = await Promise.allSettled(next.map((value) =>
      store.changePassword(account.id, 0, password, value)));
    assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
    const winner = next[attempts.findIndex((result) => result.status === "fulfilled")]!;
    assert.equal(await store.resolve(logged.token), null);
    assert.ok((await connection.db!.collection(names[4]!).findOne({ userId: account.id }))?.consumedAt instanceof Date);
    assert.equal((await connection.db!.collection(names[5]!).findOne({ userId: account.id }))?.state,
      "superseded");
    await assert.rejects(store.login(account.email, password, "192.0.2.10"));
    const renewed = await store.login(account.email, winner, "192.0.2.10");
    assert.equal(renewed.session.securityVersion, 1);
    await store.revokeSession(renewed.session.tokenHash);
    assert.equal(await store.resolve(renewed.token), null);
    assert.equal(await users.countDocuments(), 1);
  } finally {
    for (const name of created.reverse()) await connection.db!.dropCollection(name);
    await connection.close();
  }
});
