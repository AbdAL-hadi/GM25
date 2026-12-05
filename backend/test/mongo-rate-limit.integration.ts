import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { MongoClient } from "mongodb";
import { takeMongoRateLimit } from "../src/auth/mongo-rate-limit.js";
import { operationalRateLimitSchema } from "../src/security/mongo-security.schemas.js";
import { operationalDefinition } from "../src/database/mongodb/operational-schema.js";
import { loadMongoEnvironment, testMongoSettings } from "../src/database/mongodb/settings.js";

test("MongoDB rate limit is atomic across simultaneous callers and resets an expired window", async () => {
  const settings = testMongoSettings(loadMongoEnvironment());
  const name = `limits_it_${randomBytes(8).toString("hex")}`;
  const client = new MongoClient(settings.uri, {
    serverSelectionTimeoutMS: settings.timeoutMs,
    connectTimeoutMS: settings.timeoutMs,
    socketTimeoutMS: settings.timeoutMs,
  });
  await client.connect();
  const db = client.db(settings.database);
  let owned = false;
  try {
    assert.equal(await db.listCollections({ name }).hasNext(), false);
    const schema = operationalDefinition(name, operationalRateLimitSchema);
    await db.createCollection(name, { validator: schema.validator, validationAction: "error", validationLevel: "strict" });
    owned = true;
    for (const index of schema.indexes) await db.collection(name).createIndex(index.keys, index.options);
    const attempts = await Promise.allSettled(Array.from({ length: 20 }, () =>
      takeMongoRateLimit(db, "login:ip", "192.0.2.1", 10, 60_000, name)));
    assert.equal(attempts.filter((attempt) => attempt.status === "fulfilled").length, 10);
    assert.equal(attempts.filter((attempt) => attempt.status === "rejected" &&
      attempt.reason?.getStatus?.() === 429).length, 10);
    const saved = await db.collection(name).findOne({}, { projection: { bucket: 1, hits: 1 } });
    assert.match(String(saved?.bucket), /^[a-f0-9]{64}$/);
    assert.equal(saved?.hits, 11);
    await db.collection(name).updateOne({}, { $set: { expiresAt: new Date(0) } });
    await takeMongoRateLimit(db, "login:ip", "192.0.2.1", 10, 60_000, name);
    assert.equal((await db.collection(name).findOne({}))?.hits, 1);
  } finally {
    if (owned) await db.dropCollection(name);
    await client.close();
  }
});
