import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { MongoClient } from "mongodb";
import sharp from "sharp";
import { GridFsMediaStorage } from "../src/content/gridfs-media.js";
import { LocalMediaStorage } from "../src/content/media.service.js";
import { loadMongoEnvironment, testMongoSettings } from "../src/database/mongodb/settings.js";

test("GridFS persists immutable upload bytes in owned GM25_test collections", async () => {
  const settings = testMongoSettings(loadMongoEnvironment());
  assert.equal(settings.database, "GM25_test");
  const bucket = `media_it_${randomBytes(8).toString("hex")}`;
  const names = [`${bucket}.files`, `${bucket}.chunks`];
  const client = new MongoClient(settings.uri, {
    serverSelectionTimeoutMS: settings.timeoutMs,
    connectTimeoutMS: settings.timeoutMs,
    socketTimeoutMS: settings.timeoutMs,
  });
  await client.connect();
  const db = client.db(settings.database);
  try {
    const before = await db.listCollections({}, { nameOnly: true }).toArray();
    assert.ok(names.every((name) => !before.some((entry) => entry.name === name)));
    const media = new GridFsMediaStorage(db, bucket);
    const filename = "11111111-1111-4111-8111-111111111111.webp";
    const input = await sharp({ create: { width: 2, height: 2, channels: 3, background: "#123456" } }).png().toBuffer();
    const bytes = await new LocalMediaStorage().process({
      key: "11111111-1111-4111-8111-111111111111",
      filename: "fixture.png", data: input.toString("base64"), altAr: "صورة اختبار", altEn: "Test image",
    });
    const proof = await media.put(filename, bytes);
    assert.equal(proof.bytes, bytes.length);
    assert.deepEqual(await media.get(filename), bytes);
    assert.deepEqual(await media.verify(filename), proof);
    assert.deepEqual(await media.put(filename, bytes), proof);
    await assert.rejects(media.put(filename, Buffer.from("different bytes")), /fingerprint differs/);
    assert.deepEqual(await media.get(filename), bytes);
    await assert.rejects(media.get("../other.webp"), /Invalid media identity/);
    assert.equal(await db.collection(names[0]!).countDocuments({}), 1);
  } finally {
    for (const name of names) {
      if (await db.listCollections({ name }, { nameOnly: true }).hasNext()) await db.dropCollection(name);
    }
    await client.close();
  }
});
