import "reflect-metadata";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Test } from "@nestjs/testing";
import type { MongoClient } from "mongodb";
import { CatalogModule, MONGO_CATALOG } from "../src/catalog/catalog.module.js";
import { CatalogService } from "../src/catalog/catalog.service.js";
import { PUBLIC_CATALOG_READER } from "../src/catalog/catalog-reader.js";
import { MySqlCatalogReader } from "../src/catalog/mysql-catalog.reader.js";
import { ConfigurationModule, ENVIRONMENT } from "../src/config/configuration.module.js";
import { createMongoClient, MongoConnection } from "../src/database/mongodb/connection.js";
import {
  atlasMongoSettings,
  optionalMongoSettings,
  testMongoSettings,
} from "../src/database/mongodb/settings.js";

const uri = "mongodb+srv://user:fixture-secret@example.invalid/GM25";

test("MongoDB settings are opt-in and only accept the intended explicit database", () => {
  assert.equal(optionalMongoSettings({ MONGODB_URI: "invalid" }), undefined);
  assert.equal(
    optionalMongoSettings({ MONGODB_ENABLED: "false", MONGODB_TIMEOUT_MS: "invalid" }),
    undefined,
  );
  assert.throws(() => optionalMongoSettings({ MONGODB_ENABLED: "yes" }), /MONGODB_ENABLED/);
  assert.equal(
    optionalMongoSettings({ MONGODB_ENABLED: "true", MONGODB_URI: uri })?.database,
    "GM25",
  );
  assert.equal(
    atlasMongoSettings({ MONGODB_URI: uri, MONGODB_TIMEOUT_MS: "1200" }).timeoutMs,
    1200,
  );
  for (const invalid of [
    undefined,
    uri.replace("GM25", "other"),
    uri.replace("/GM25", "/"),
    `${uri}?tlsInsecure=true`,
    `${uri}?ssl=false`,
    uri.replace("GM25", "%ZZ"),
  ]) {
    assert.throws(
      () => atlasMongoSettings({ MONGODB_URI: invalid }),
      (error: unknown) =>
        error instanceof Error &&
        /GM25/.test(error.message) &&
        !error.message.includes("fixture-secret"),
    );
  }
  assert.throws(
    () => atlasMongoSettings({ MONGODB_URI: uri, MONGODB_TIMEOUT_MS: "20000" }),
    /MONGODB_TIMEOUT_MS/,
  );
  assert.throws(() => testMongoSettings({ MONGODB_URI: uri }), /MONGODB_TEST_URI/);
  assert.throws(() => testMongoSettings({ MONGODB_TEST_URI: uri }), /MONGODB_TEST_URI/);
  assert.throws(
    () => testMongoSettings({ MONGODB_TEST_URI: uri.replace("GM25", "%47%4D25") }),
    /MONGODB_TEST_URI/,
  );
  assert.equal(
    testMongoSettings({ MONGODB_TEST_URI: "mongodb://127.0.0.1/GM25_test" }).database,
    "GM25_test",
  );
  assert.throws(
    () => testMongoSettings({ MONGODB_TEST_URI: uri.replace("GM25", "gm25_test") }),
    /GM25_test/,
  );
  assert.throws(
    () => testMongoSettings({ MONGODB_TEST_URI: uri.replace("GM25", "voic_catalog_test_one") }),
    /GM25_test/,
  );
  assert.throws(
    () => testMongoSettings({ MONGODB_TEST_URI: uri.replace("GM25", "GM25_test?tls=false") }),
    /GM25_test/,
  );
});

test("client options bound connection, checkout and socket timeouts with verified TLS", async () => {
  const client = createMongoClient(
    atlasMongoSettings({ MONGODB_URI: uri, MONGODB_TIMEOUT_MS: "1200" }),
  );
  try {
    assert.equal(client.options.tls, true);
    assert.equal(client.options.connectTimeoutMS, 1200);
    assert.equal(client.options.serverSelectionTimeoutMS, 1200);
    assert.equal(client.options.socketTimeoutMS, 1200);
    assert.equal(client.options.waitQueueTimeoutMS, 1200);
  } finally {
    await client.close();
  }
  assert.throws(
    () => createMongoClient(atlasMongoSettings({ MONGODB_URI: `${uri}?unknown-option=true` })),
    { message: "MongoDB connection settings are invalid" },
  );
});

test("connection is lazy, coalesces concurrent probes, allows retry and closes once", async () => {
  let pings = 0,
    connects = 0,
    closes = 0;
  const fakeClient = {
    connect: async () => {
      connects++;
    },
    db: (name: string) => {
      assert.equal(name, "GM25");
      return {
        command: async (command: object, options: { signal: AbortSignal }) => {
          assert.deepEqual(command, { ping: 1 });
          assert.ok(options.signal instanceof AbortSignal);
          if (++pings === 1) throw new Error("synthetic first failure");
        },
      };
    },
    close: async () => {
      closes++;
    },
  } as unknown as MongoClient;
  const connection = new MongoConnection(atlasMongoSettings({ MONGODB_URI: uri }), fakeClient);
  assert.equal(pings, 0);
  assert.equal(connects, 0);
  const first = connection.ping();
  assert.equal(first, connection.ping());
  await assert.rejects(first, /synthetic/);
  await connection.ping();
  assert.equal(pings, 2);
  assert.equal(connects, 1);
  await Promise.all([connection.onApplicationShutdown(), connection.onApplicationShutdown()]);
  assert.equal(closes, 1);
  await assert.rejects(connection.ping(), /unavailable/);
  await assert.rejects(new MongoConnection(undefined).ping(), /unavailable/);
});

test("shutdown closes the client after a pending connection settles", async () => {
  const steps: string[] = [];
  let finish: () => void = () => {};
  const fakeClient = {
    connect: () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    close: async () => {
      steps.push("closed");
    },
  } as unknown as MongoClient;
  const connection = new MongoConnection(atlasMongoSettings({ MONGODB_URI: uri }), fakeClient);
  const probing = connection.ping();
  const closed = connection.onApplicationShutdown();
  assert.deepEqual(steps, []);
  finish();
  await assert.rejects(probing, /unavailable/);
  await closed;
  assert.deepEqual(steps, ["closed"]);
});

test("Nest keeps the public catalog on the MySQL reader and registers a separate internal service", async () => {
  const app = await Test.createTestingModule({ imports: [ConfigurationModule, CatalogModule] })
    .overrideProvider(ENVIRONMENT)
    .useValue({ nodeEnv: "test" })
    .overrideProvider(MongoConnection)
    .useValue(new MongoConnection(undefined))
    .compile();
  try {
    assert.ok(app.get(PUBLIC_CATALOG_READER) instanceof MySqlCatalogReader);
    const internal = app.get<CatalogService>(MONGO_CATALOG);
    assert.notEqual(internal, app.get(CatalogService));
    await assert.rejects(internal.featured("ar"), { status: 503 });
  } finally {
    await app.close();
  }
});
