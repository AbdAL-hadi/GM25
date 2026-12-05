import "reflect-metadata";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Db, MongoClient } from "mongodb";
import {
  catalogDocuments,
  parseCatalogTransfer,
  transferToMongo,
  type CatalogTransfer,
} from "../src/catalog/catalog-transfer.js";
import { catalogCollections } from "../src/catalog/mongo-catalog.schema.js";
import { catalogFixture } from "./fixtures/catalog.js";

function snapshot(): CatalogTransfer {
  return structuredClone({
    version: 1,
    capturedAt: "2026-12-05T12:00:00.000Z",
    source: {
      ...catalogFixture,
      rows: catalogFixture.rows.map((row) => ({ ...row, privateNotes: null })),
    },
    published: { development: catalogFixture, production: catalogFixture },
  });
}

test("catalog transfer preserves source identities, unpublished translations and Decimal128 scale", () => {
  const value = snapshot();
  const docs = catalogDocuments(parseCatalogTransfer(value));
  assert.equal(docs.products.length, value.source.rows.length);
  const cocoa = docs.products.find(({ id }) => id === "cocoa");
  assert.equal(cocoa?.slug, "cocoa-special");
  assert.equal(cocoa?.image, "/assets/test/cocoa.webp");
  assert.equal(docs.products.find(({ id }) => id === "almond")?.translations.en.published, false);
  assert.equal(docs.packages.find(({ id }) => id === "cocoa-500g")?.amount.toString(), "0.500");
  assert.throws(() => parseCatalogTransfer({ version: 1 }), /invalid snapshot envelope/);
});

test("catalog transfer refuses duplicates, broken relations and invalid decimal precision before writing", () => {
  const value = snapshot();
  value.source.rows[0]!.slug = value.source.rows[1]!.slug;
  value.source.rows[0]!.brandKey = "unknown";
  value.source.packages[0]!.productId = "missing";
  value.source.packages[0]!.amount = "0.1234";
  value.source.translations.push(value.source.translations[0]!);
  assert.throws(
    () => catalogDocuments(value),
    (error: unknown) =>
      error instanceof Error &&
      [
        "duplicate product slugs",
        "repeats a product/locale",
        "invalid ID, slug, or term reference",
        "invalid ID or product reference",
        "invalid DECIMAL(10,3) amount",
      ].every((message) => error.message.includes(message)),
  );
});

test("import identifies a divergent existing key, preserves other records and performs no writes", async () => {
  const docs = catalogDocuments(snapshot());
  let insertions = 0;
  const target = [
    { ...docs.products[0], referenceOrder: 999 },
    { id: "existing-extra", slug: "existing-extra" },
  ];
  const db = {
    databaseName: "GM25_test",
    listCollections: () => ({
      toArray: async () =>
        Object.values(catalogCollections).map((name) => ({ name, type: "collection" })),
    }),
    collection: (name: string) => ({
      find: () => ({ toArray: async () => (name === catalogCollections.products ? target : []) }),
      insertMany: async () => {
        insertions++;
      },
    }),
  } as unknown as Db;
  const client = {
    withSession: async (run: (session: unknown) => unknown) =>
      run({ withTransaction: async (write: () => unknown) => write() }),
  } as unknown as MongoClient;
  const result = await transferToMongo(db, client, docs, true, AbortSignal.timeout(1000), 1000);
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.counts.products.targetOnly, 1);
  assert.equal(insertions, 0);
  await assert.rejects(
    transferToMongo(
      { databaseName: "GM25" } as Db,
      client,
      docs,
      true,
      AbortSignal.timeout(1000),
      1000,
    ),
    /GM25_test/,
  );
});
