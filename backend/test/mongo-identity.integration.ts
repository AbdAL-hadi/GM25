import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import mongoose from "mongoose";
import * as argon2 from "argon2";
import { loadMongoEnvironment, testMongoSettings } from "../src/database/mongodb/settings.js";
import { authSessionSchema, authUserSchema } from "../src/auth/mongo-identity.schemas.js";
import { operationalDefinition } from "../src/database/mongodb/operational-schema.js";

test("Mongoose identity models enforce validation and uniqueness on isolated GM25_test collections", async () => {
  const settings = testMongoSettings(loadMongoEnvironment());
  assert.equal(settings.database, "GM25_test");
  const run = randomBytes(8).toString("hex");
  const names = [`auth_users_it_${run}`, `auth_sessions_it_${run}`];
  const connection = await mongoose.createConnection(settings.uri, {
    autoIndex: false,
    autoCreate: false,
    serverSelectionTimeoutMS: settings.timeoutMs,
    connectTimeoutMS: settings.timeoutMs,
    socketTimeoutMS: settings.timeoutMs,
  }).asPromise();
  const created: string[] = [];
  try {
    const existing = new Set((await connection.db!.listCollections({}, { nameOnly: true }).toArray()).map((entry) => entry.name));
    assert.ok(names.every((name) => !existing.has(name)));
    const User = connection.model(`IdentityUser_${run}`, authUserSchema.clone(), names[0]);
    const Session = connection.model(`IdentitySession_${run}`, authSessionSchema.clone(), names[1]);
    await connection.db!.createCollection(names[0]!, {
      validator: operationalDefinition(names[0]!, authUserSchema).validator,
      validationLevel: "strict",
      validationAction: "error",
    });
    created.push(names[0]!);
    await connection.db!.createCollection(names[1]!, {
      validator: operationalDefinition(names[1]!, authSessionSchema).validator,
      validationLevel: "strict",
      validationAction: "error",
    });
    created.push(names[1]!);
    await User.createIndexes();
    await Session.createIndexes();
    const account = {
      id: "11111111-1111-4111-8111-111111111111",
      email: `identity-${run}@example.test`,
      passwordHash: await argon2.hash("isolated test password", { type: argon2.argon2id }),
      role: "customer" as const,
      kind: "individual" as const,
      name: "Isolated identity fixture",
      company: null,
      country: "PS",
      phone: null,
      emailVerifiedAt: null,
      securityVersion: 0,
      createdAt: new Date(),
      suspendedAt: null,
      staffRevision: 0,
    };
    await User.create(account);
    await assert.rejects(connection.db!.collection(names[0]!).insertOne({ id: "missing-fields" }),
      (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === 121);
    assert.equal((await User.findOne({ id: account.id }).lean())?.passwordHash, undefined);
    await assert.rejects(User.create({ ...account, id: "22222222-2222-4222-8222-222222222222" }),
      (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === 11000);
    await assert.rejects(new User({ ...account, id: "33333333-3333-4333-8333-333333333333", email: `invalid-${run}@example.test`, role: "owner" }).save());
    assert.throws(() => new User({ ...account, id: "44444444-4444-4444-8444-444444444444", email: `extra-${run}@example.test`, secretField: "forbidden" }));
    const session = {
      tokenHash: "a".repeat(64), userId: account.id, securityVersion: 0,
      expiresAt: new Date(Date.now() + 60_000), assurance: "password" as const,
      authenticatedAt: new Date(), mfaAt: null, attempts: 0,
    };
    await Session.create(session);
    await assert.rejects(Session.create(session),
      (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === 11000);
    assert.equal(await User.countDocuments(), 1);
    assert.equal(await Session.countDocuments(), 1);
    assert.ok((await User.collection.indexes()).some((index) => index.name === "user_email" && index.unique));
    assert.ok((await Session.collection.indexes()).some((index) => index.name === "session_token" && index.unique));
  } finally {
    for (const name of created.reverse()) await connection.db!.dropCollection(name);
    await connection.close();
  }
});
