import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { MongoServerError, ObjectId } from "mongodb";
import { compareCatalogReaders } from "../src/catalog/catalog-parity.js";
import { MongoCatalogReader } from "../src/catalog/mongo-catalog.reader.js";
import {
  CatalogOperationError,
  catalogOperation,
  fixtureCollections,
  initializeTestCatalog,
  inspectTestCatalog,
  requireCatalogTestDatabase,
} from "../src/catalog/mongo-catalog.schema.js";
import { MongoConnection } from "../src/database/mongodb/connection.js";
import { loadMongoEnvironment, testMongoSettings } from "../src/database/mongodb/settings.js";
import { mongoCatalogFixture, mysqlFixtureReader } from "./fixtures/catalog.js";

const input = loadMongoEnvironment();
const serverCode = (code: number) => (error: unknown) =>
  error instanceof MongoServerError && error.code === code;

test(
  "Atlas catalog integration in GM25_test with isolated fixture collections",
  {
    skip: !input.MONGODB_TEST_URI && "MONGODB_TEST_URI was not supplied",
  },
  async (t) => {
    const connection = new MongoConnection(testMongoSettings(input));
    const runId = randomUUID().replaceAll("-", "");
    const names = fixtureCollections(runId);
    const created = new Set<string>();
    const fixture = mongoCatalogFixture();
    const batches = {
      [names.products]: fixture.catalog_products,
      [names.terms]: fixture.catalog_terms,
      [names.packages]: fixture.catalog_packages,
    };
    const product = fixture.catalog_products[0]!;
    const rollbackId = new ObjectId(),
      duplicateProductId = new ObjectId(),
      duplicateSlugId = new ObjectId(),
      duplicateTermId = new ObjectId(),
      duplicatePackageId = new ObjectId(),
      invalidId = new ObjectId();
    const ownedIds = new Map(
      Object.entries(batches).map(([name, docs]) => [name, docs.map(({ _id }) => _id)]),
    );
    ownedIds.get(names.products)!.push(rollbackId, duplicateProductId, duplicateSlugId);
    ownedIds.get(names.terms)!.push(duplicateTermId);
    ownedIds.get(names.packages)!.push(invalidId, duplicatePackageId);
    const results: Record<string, unknown> = { runId };
    let stage = "ping";
    try {
      await connection.ping();
      stage = "inspect prior collections";
      results.before = await connection.run((db, _client, signal, ms) =>
        inspectTestCatalog(db, signal, ms),
      );
      stage = "create fixture collections and indexes";
      await connection.run(async (db, _client, signal, ms) => {
        const paths = Object.values(names);
        const prior = await db.listCollections({}, { nameOnly: true, signal }).toArray();
        assert.ok(prior.every(({ name }) => !paths.includes(name)));
        await initializeTestCatalog(db, signal, ms, runId, created);
        assert.equal(created.size, paths.length);
      });

      stage = "insert fixtures and verify unique indexes and schema validation";
      await connection.run(async (db) => {
        for (const [name, docs] of Object.entries(batches))
          await catalogOperation(`insert ${name}`, () => db.collection(name).insertMany(docs));
        const products = db.collection(names.products);
        const terms = db.collection(names.terms);
        const packages = db.collection(names.packages);
        await assert.rejects(
          products.insertOne({
            ...product,
            _id: duplicateProductId,
            slug: "different-fixture-slug",
          }),
          serverCode(11000),
        );
        await assert.rejects(
          products.insertOne({ ...product, _id: duplicateSlugId, id: "different-fixture-id" }),
          serverCode(11000),
        );
        await assert.rejects(
          terms.insertOne({ ...fixture.catalog_terms[0]!, _id: duplicateTermId }),
          serverCode(11000),
        );
        await assert.rejects(
          packages.insertOne({ ...fixture.catalog_packages[0]!, _id: duplicatePackageId }),
          serverCode(11000),
        );
        await assert.rejects(
          packages.insertOne({ _id: invalidId, id: "invalid-fixture" }),
          serverCode(121),
        );
      });
      results.uniqueIndexesVerified = 4;
      results.validatorRejected = true;

      stage = "execute transaction rollback";
      await connection.run(async (db, client, signal, maxTimeMS) => {
        const products = db.collection(names.products);
        await assert.rejects(
          client.withSession((session) =>
            session.withTransaction(
              async () => {
                const insert = await products.insertOne(
                  { ...product, _id: rollbackId, id: "rollback-fixture", slug: "rollback-fixture" },
                  { session },
                );
                assert.equal(insert.acknowledged, true);
                await db
                  .collection(names.packages)
                  .insertOne({ _id: invalidId, id: "invalid-fixture" }, { session });
              },
              {
                readConcern: { level: "snapshot" },
                writeConcern: { w: "majority" },
                maxCommitTimeMS: maxTimeMS,
              },
            ),
          ),
          serverCode(121),
        );
        assert.equal(await products.findOne({ _id: rollbackId }, { signal, maxTimeMS }), null);
      });
      results.rollbackVerified = true;

      stage = "reapply schema and verify fixture data preservation";
      await connection.run(async (db, _client, signal, maxTimeMS) => {
        await initializeTestCatalog(db, signal, maxTimeMS, runId, created);
        for (const [name, docs] of Object.entries(batches)) {
          const collection = db.collection(name);
          const records = await collection.find({}, { signal, maxTimeMS }).toArray();
          assert.deepEqual(
            new Map(records.map((doc) => [doc._id.toHexString(), doc])),
            new Map(docs.map((doc) => [doc._id.toHexString(), doc])),
          );
        }
      });
      results.schemaReapplyPreserved = true;

      stage = "compare catalog readers on fixtures";
      for (const mode of ["development", "production"] as const) {
        const mongo = new MongoCatalogReader(connection, { nodeEnv: mode });
        const parity = await compareCatalogReaders(
          await mysqlFixtureReader(mode).read(),
          await mongo.readFixture(runId),
        );
        results[mode] = parity;
        assert.deepEqual(parity.differences, []);
      }
    } catch (error) {
      if (error instanceof CatalogOperationError) throw error;
      const code =
        error instanceof MongoServerError && typeof error.code === "number"
          ? ` (MongoDB code ${error.code})`
          : "";
      throw new Error(`GM25_test integration failed at ${stage}${code}.`);
    } finally {
      try {
        const cleanup = created.size
          ? await connection.run(async (db, _client, signal, maxTimeMS) => {
              requireCatalogTestDatabase(db);
              let deleted = 0;
              let emptyCollectionsRemoved = 0;
              for (const name of created) {
                const collection = db.collection(name);
                const ids = ownedIds.get(name)!;
                deleted += (
                  await catalogOperation(`delete owned fixture IDs in ${name}`, () =>
                    collection.deleteMany({ _id: { $in: ids } }, { maxTimeMS }),
                  )
                ).deletedCount;
                const remaining = await collection.findOne(
                  {},
                  { projection: { _id: 1 }, signal, maxTimeMS },
                );
                if (remaining === null) {
                  await catalogOperation(`dropCollection (empty, owned) ${name}`, () =>
                    collection.drop(),
                  );
                  emptyCollectionsRemoved++;
                }
              }
              return {
                deleted,
                emptyCollectionsRemoved,
                retainedCollections: created.size - emptyCollectionsRemoved,
              };
            })
          : { deleted: 0, emptyCollectionsRemoved: 0, retainedCollections: 0 };
        results.cleanup = cleanup;
        await mkdir(".tmp/mongodb-catalog", { recursive: true });
        await writeFile(
          `.tmp/mongodb-catalog/integration-${runId}.json`,
          JSON.stringify(results, null, 2) + "\n",
          { flag: "wx", mode: 0o600 },
        );
        t.diagnostic(
          JSON.stringify({
            ...results,
            development: (results.development as { checks: number } | undefined)?.checks,
            production: (results.production as { checks: number } | undefined)?.checks,
          }),
        );
      } finally {
        await connection.onApplicationShutdown();
      }
    }
  },
);
