import "reflect-metadata";
import assert from "node:assert/strict";
import { test } from "node:test";
import { CatalogService } from "../src/catalog/catalog.service.js";
import { parseCatalogQuery } from "../src/catalog/catalog.query.js";
import { MongoCatalogReader } from "../src/catalog/mongo-catalog.reader.js";
import { catalogSchema, initializeTestCatalog } from "../src/catalog/mongo-catalog.schema.js";
import { MongoConnection } from "../src/database/mongodb/connection.js";
import { testMongoSettings } from "../src/database/mongodb/settings.js";
import { mongoFixtureClient, mysqlFixtureReader } from "./fixtures/catalog.js";
import type { Db } from "mongodb";

const query = (raw: Record<string, unknown> = {}) =>
  parseCatalogQuery(raw, [
    "lang",
    "q",
    "category",
    "brand",
    "usage",
    "use",
    "size",
    "sort",
    "page",
    "pageSize",
  ]);

for (const nodeEnv of ["development", "production"] as const) {
  test(`MongoDB and MySQL readers preserve public catalog contracts in ${nodeEnv}`, async () => {
    const connection = new MongoConnection(
      testMongoSettings({
        MONGODB_TEST_URI: "mongodb://127.0.0.1/voic_catalog_test_fixture",
      }),
      mongoFixtureClient(),
    );
    const reader = new MongoCatalogReader(connection, { nodeEnv });
    const mongo = new CatalogService(reader);
    const mysql = new CatalogService(mysqlFixtureReader(nodeEnv));
    try {
      const snapshot = await reader.read();
      assert.equal(snapshot.packages[0]?.amount, "0.500");
      assert.ok(snapshot.rows.every((row) => !("privateNotes" in row) && !("_id" in row)));
      for (const lang of ["ar", "en"] as const) {
        for (const raw of [
          {},
          { q: "أَلْكَاكَاو" },
          { q: "CHOCO" },
          { category: "Spreads", brand: "العلامة", usage: "Baking", use: "Cooking", size: "500 g" },
          { pageSize: "1", page: "2", sort: "asc" },
          { sort: "desc" },
          { page: "80" },
        ]) {
          const options = query({ lang, ...raw });
          assert.deepEqual(await mongo.list(options), await mysql.list(options));
          assert.deepEqual(await mongo.filters(options), await mysql.filters(options));
        }
        for (const read of [
          (catalog: CatalogService) => catalog.detail("cocoa-special", lang),
          (catalog: CatalogService) => catalog.detail("almond", lang),
          (catalog: CatalogService) => catalog.related("cocoa", lang),
          (catalog: CatalogService) => catalog.featured(lang),
          (catalog: CatalogService) =>
            catalog.lookup(["beta", "missing", "cocoa", "dev-date"], lang),
        ])
          assert.deepEqual(await read(mongo), await read(mysql));
      }
      const list = await mongo.list(query({ lang: "en", sort: "reference" }));
      assert.deepEqual(
        list.items.map(({ id }) => id),
        nodeEnv === "production"
          ? ["cocoa", "almond", "beta"]
          : ["cocoa", "almond", "beta", "dev-date"],
      );
      assert.deepEqual(
        (await mongo.list(query({ q: "CHOCO" }))).items.map(({ id }) => id),
        ["cocoa"],
      );
      assert.equal((await mongo.list(query({ page: "80" }))).invalidPage, true);
      const cocoa = await mongo.detail("cocoa-special", "en");
      assert.equal(cocoa.image, "/assets/test/cocoa.webp");
      assert.equal(cocoa.ingredientsEn, undefined);
      assert.deepEqual(cocoa.packageOptions, [
        { id: "cocoa-500g", label: "500 g · Tub" },
        { id: "cocoa-100g", label: "100 g" },
      ]);
      assert.deepEqual((await mongo.detail("almond", "en")).availableLocales, ["ar"]);
      assert.equal((await mongo.detail("almond", "en")).name, "");
      assert.equal((await mongo.detail("beta", "ar")).image, undefined);
      for (const catalog of [mongo, mysql]) {
        await assert.rejects(catalog.detail("orphan", "ar"), { status: 404 });
        await assert.rejects(catalog.list(query({ size: "hidden-size" })), { status: 400 });
      }
    } finally {
      await connection.onApplicationShutdown();
    }
  });
}

test("catalog errors fail explicitly and schema initialization cannot touch GM25", async () => {
  const catalog = new CatalogService({
    read: async () => {
      throw new Error("private fixture failure");
    },
  });
  await assert.rejects(catalog.list(query()), { status: 503, message: "Service Unavailable" });
  await assert.rejects(
    initializeTestCatalog({ databaseName: "GM25" } as Db, AbortSignal.timeout(500), 500),
    /separate catalog test database/,
  );
  assert.equal(catalogSchema.length, 3);
  assert.ok(
    catalogSchema.every(
      ({ validator, indexes }) => validator.$jsonSchema && indexes.some((index) => index.unique),
    ),
  );
  const connection = new MongoConnection(
    testMongoSettings({
      MONGODB_TEST_URI: "mongodb://127.0.0.1/voic_catalog_test_fixture",
    }),
    mongoFixtureClient({ initialized: false }),
  );
  try {
    const incomplete = new CatalogService(new MongoCatalogReader(connection, { nodeEnv: "test" }));
    await assert.rejects(incomplete.list(query()), { status: 503 });
  } finally {
    await connection.onApplicationShutdown();
  }
});
