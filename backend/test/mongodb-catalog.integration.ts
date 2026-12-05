import "reflect-metadata";
import assert from "node:assert/strict";
import { test } from "node:test";
import { MongoServerError } from "mongodb";
import { CatalogService } from "../src/catalog/catalog.service.js";
import { parseCatalogQuery } from "../src/catalog/catalog.query.js";
import { MongoCatalogReader } from "../src/catalog/mongo-catalog.reader.js";
import { catalogCollections, initializeTestCatalog } from "../src/catalog/mongo-catalog.schema.js";
import { MongoConnection } from "../src/database/mongodb/connection.js";
import { loadMongoEnvironment, testMongoSettings } from "../src/database/mongodb/settings.js";
import { mongoCatalogFixture, mysqlFixtureReader } from "./fixtures/catalog.js";

const input = loadMongoEnvironment();
test(
  "real MongoDB catalog schema and read parity",
  {
    skip: !input.MONGODB_TEST_URI && "A separate MONGODB_TEST_URI was not supplied",
  },
  async () => {
    const settings = testMongoSettings(input);
    const connection = new MongoConnection(settings);
    try {
      try {
        await connection.run(async (db, _client, signal, maxTimeMS) => {
          if (await db.listCollections({}, { nameOnly: true, signal }).hasNext())
            throw new Error("A fresh disposable catalog test database is required");
          await initializeTestCatalog(db, signal, maxTimeMS);
        });
        await connection.run((db, _client, signal, maxTimeMS) =>
          initializeTestCatalog(db, signal, maxTimeMS),
        );
        await connection.run(async (db, _client, signal) => {
          const fixture = mongoCatalogFixture();
          for (const [name, documents] of Object.entries(fixture)) {
            signal.throwIfAborted();
            await db.collection(name).insertMany(documents);
          }
          const products = db.collection(catalogCollections.products);
          const { _id, ...duplicate } = fixture[catalogCollections.products][0]!;
          await assert.rejects(
            products.insertOne(duplicate),
            (e: unknown) => e instanceof MongoServerError && e.code === 11000,
          );
          await assert.rejects(
            products.insertOne({ id: "invalid-fixture" }),
            (e: unknown) => e instanceof MongoServerError && e.code === 121,
          );
        });
        const mongo = new CatalogService(
          new MongoCatalogReader(connection, { nodeEnv: "production" }),
        );
        const mysql = new CatalogService(mysqlFixtureReader("production"));
        const query = parseCatalogQuery({ lang: "en", size: "500 g" }, ["lang", "size"]);
        assert.deepEqual(await mongo.list(query), await mysql.list(query));
        assert.deepEqual(await mongo.filters(query), await mysql.filters(query));
        assert.deepEqual(
          await mongo.detail("cocoa-special", "ar"),
          await mysql.detail("cocoa-special", "ar"),
        );
      } catch (error) {
        if (error instanceof assert.AssertionError) throw error;
        throw new Error(
          "MongoDB integration failed. Check the separate test database, replica set and permissions.",
        );
      }
    } finally {
      await connection.onApplicationShutdown();
    }
  },
);
