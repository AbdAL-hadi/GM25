import "reflect-metadata";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { HttpException } from "@nestjs/common";
import { BSON, MongoServerError, type Db } from "mongodb";
import { CatalogProduct, CatalogTerm } from "../src/catalog/catalog.entities.js";
import { CatalogService } from "../src/catalog/catalog.service.js";
import { MongoCatalogReader } from "../src/catalog/mongo-catalog.reader.js";
import {
  catalogCollections,
  catalogOperation,
  fixtureCollections,
  initializeTestCatalog,
  requireCatalogTestDatabase,
} from "../src/catalog/mongo-catalog.schema.js";
import {
  ContentDocument,
  ContentMedia,
  ContentMediaUsage,
  ContentRevision,
  EditorialEvent,
  type ContentBody,
  type ContentKind,
} from "../src/content/content.entities.js";
import { EditorialWorkflow, type EditorialActor } from "../src/content/editorial-workflow.js";
import {
  editorialFixtureCollections,
  initializeEditorial,
} from "../src/content/mongo-editorial.schema.js";
import { MongoEditorialStore } from "../src/content/mongo-editorial.store.js";
import { MongoConnection } from "../src/database/mongodb/connection.js";
import { loadMongoEnvironment, testMongoSettings } from "../src/database/mongodb/settings.js";
import { collectMySqlParity, verifyEditorialParity } from "./fixtures/editorial-parity.js";

const env = loadMongoEnvironment();
const actor = (
  role: EditorialActor["role"],
  emailVerifiedAt: Date | null = new Date(),
): EditorialActor => ({ id: randomUUID(), role, emailVerifiedAt });
const response = (error: unknown, code: string) =>
  error instanceof HttpException &&
  typeof error.getResponse() === "object" &&
  (error.getResponse() as { code?: string }).code === code;
const mongoCode = (code: number) => (error: unknown) =>
  error instanceof MongoServerError && error.code === code;
const request = (action: string, version: number, extra: ContentBody = {}) => ({
  key: randomUUID(),
  version,
  action,
  ...extra,
});

async function canonicalCatalog(db: Db, signal: AbortSignal, maxTimeMS: number) {
  requireCatalogTestDatabase(db);
  const counts: Record<string, number> = {};
  const digest = createHash("sha256");
  for (const name of Object.values(catalogCollections)) {
    const records = await db
      .collection(name)
      .find({}, { signal, maxTimeMS, sort: { _id: 1 } })
      .toArray();
    counts[name] = records.length;
    digest.update(BSON.EJSON.stringify(records, { relaxed: false }));
  }
  return { counts, fingerprint: digest.digest("hex") };
}

test(
  "real MongoDB editorial transactions, media references and MySQL public view parity",
  {
    skip: !env.MONGODB_TEST_URI && "MONGODB_TEST_URI was not supplied",
  },
  async (t) => {
    const connection = new MongoConnection(testMongoSettings(env));
    const runId = randomUUID().replaceAll("-", "");
    const names = editorialFixtureCollections(runId);
    const catalog = fixtureCollections(runId);
    const owned = new Set<string>();
    const expectedNames = new Set([...Object.values(names), ...Object.values(catalog)]);
    const report: Record<string, unknown> = { runId, target: "GM25_test" };
    let before: Awaited<ReturnType<typeof canonicalCatalog>> | undefined;
    let stage = "ping and canonical catalog";
    try {
      await connection.ping();
      before = await connection.run((db, _client, signal, maxTimeMS) =>
        canonicalCatalog(db, signal, maxTimeMS),
      );
      assert.equal(
        Object.values(before.counts).reduce((a, b) => a + b),
        48,
      );

      stage = "initialize isolated schemas";
      await connection.run(async (db, _client, signal, ms) => {
        const current = await db.listCollections({}, { nameOnly: true, signal }).toArray();
        assert.ok(current.every(({ name }) => !expectedNames.has(name)));
        await initializeTestCatalog(db, signal, ms, runId, owned);
        await initializeEditorial(db, signal, ms, runId, owned);
      });
      assert.equal(owned.size, 9);
      const store = new MongoEditorialStore(connection, runId);
      const workflow = new EditorialWorkflow();
      const admin = actor("administrator"),
        editor = actor("content_editor");
      const apply = (who: EditorialActor, kind: ContentKind, id: string, input: ContentBody) =>
        store.write((unit) => workflow.apply(unit, who, kind, id, input));
      const mediaAction = (id: string, input: ContentBody) =>
        store.write((unit) => workflow.changeMedia(unit, editor, id, input));
      await assert.rejects(
        new MongoEditorialStore(connection).write(async () => {}),
        /isolated rehearsal scope/,
      );

      stage = "capture read-only MySQL content and compare real public responses";
      const mysql = await collectMySqlParity();
      await connection.run(async (db) => {
        await db
          .collection(names.documents)
          .insertMany(mysql.documents, { forceServerObjectId: true });
        await db
          .collection(names.revisions)
          .insertMany(mysql.revisions, { forceServerObjectId: true });
      });
      await store.read(async (unit) => {
        const documents = await unit.find(ContentDocument);
        const revisions = await unit.find(ContentRevision);
        assert.deepEqual(
          new Map(documents.map((row) => [row.key, row])),
          new Map(mysql.documents.map((row) => [row.key, { ...row }])),
        );
        assert.deepEqual(
          new Map(revisions.map((row) => [row.id, row])),
          new Map(mysql.revisions.map((row) => [row.id, { ...row }])),
        );
      });
      await verifyEditorialParity(store, mysql);
      report.mysqlParity = {
        checks: mysql.cases.length,
        documents: mysql.documents.length,
        revisions: mysql.revisions.length,
        ...mysql.media,
      };

      stage = "validate schema, production approval, and seed scoped metadata";
      await connection.run(async (db) => {
        await assert.rejects(
          db.collection(names.documents).insertOne({ id: "invalid" }),
          mongoCode(121),
        );
        const { ...existing } = mysql.documents[0]!;
        await assert.rejects(db.collection(names.documents).insertOne(existing), mongoCode(11000));
      });
      const mediaId = randomUUID(),
        filename = `${mediaId}.webp`;
      const media: ContentMedia = {
        id: mediaId,
        filename,
        url: `/api/v1/media/${filename}`,
        source: "upload",
        altAr: "صورة اختبار",
        altEn: "Fixture image metadata",
        version: 1,
        archived: false,
        createdAt: new Date(),
      };
      await store.write(async (unit) => {
        await unit.insert(CatalogTerm, {
          id: "p3-brand",
          kind: "brand",
          ar: "علامة",
          en: "Fixture brand",
          published: true,
        });
        await unit.insert(CatalogTerm, {
          id: "p3-category",
          kind: "category",
          ar: "فئة",
          en: "Fixture category",
          published: true,
        });
        await unit.insert(ContentMedia, media);
      });
      const id = "p3-product";
      const body = {
        id,
        slug: id,
        nameAr: "المنتج",
        nameEn: "Fixture product",
        descriptionAr: "وصف",
        descriptionEn: "Description",
        ingredientsAr: null,
        ingredientsEn: null,
        ingredientsApproved: false,
        brandKey: "p3-brand",
        categoryKey: "p3-category",
        useKeys: [],
        displayUseKeys: [],
        referenceOrder: 5,
        featuredOrder: null,
        image: media.url,
        packages: [
          {
            id: "p3-product-500g",
            position: 0,
            sizeKey: "500g",
            sizeAr: "٥٠٠ غ",
            sizeEn: "500 g",
            amount: "500.000",
            unit: "g",
            packagingAr: null,
            packagingEn: null,
            packagingPublished: false,
            published: true,
          },
        ],
      };
      await assert.rejects(
        apply(actor("content_editor", null), "products", id, request("create", 0, { body })),
        (e: unknown) => response(e, "CONTENT_FORBIDDEN"),
      );
      const created = await apply(editor, "products", id, request("create", 0, { body }));
      assert.equal(await store.read((u) => u.findOneBy(CatalogProduct, { id })), null);
      await assert.rejects(store.publicMediaMetadata(false, filename), { status: 404 });

      stage = "concurrent save, receipt replay and fingerprint conflict";
      const saves = [
        request("save", 1, { body: { ...body, nameEn: "First edit" } }),
        request("save", 1, { body: { ...body, nameEn: "Second edit" } }),
      ];
      const results = await Promise.allSettled(
        saves.map((input) => apply(editor, "products", id, input)),
      );
      const winner = results.findIndex((result) => result.status === "fulfilled");
      assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
      const failure = results.find((result) => result.status === "rejected");
      assert.ok(failure && response(failure.reason, "CONTENT_CONFLICT"));
      const replay = await apply(editor, "products", id, saves[winner]!);
      assert.equal(replay.version, 2);
      await assert.rejects(
        apply(editor, "products", id, { ...saves[winner]!, body }),
        (e: unknown) => response(e, "IDEMPOTENCY_CONFLICT"),
      );
      const checkHistory = () =>
        store.read((u) =>
          u.find(ContentRevision, {
            where: { documentKey: created.key },
            order: { number: "ASC" },
          }),
        );
      assert.equal((await checkHistory()).length, 2);
      assert.equal(
        (
          await store.read((u) =>
            u.find(EditorialEvent, { where: { requestKey: saves[winner]!.key } }),
          )
        ).length,
        1,
      );
      report.concurrentSave = { success: 1, conflicts: 1, replayVersions: 0 };

      stage = "rollback product publication, then race publish and media archive";
      await apply(editor, "products", id, request("review", 2));
      const publish = request("publish", 3, {
        approveForProduction: true,
        confirmation: "APPROVE BOTH LOCALES",
      });
      await assert.rejects(apply(editor, "products", id, publish), (e: unknown) =>
        response(e, "CONTENT_FORBIDDEN"),
      );
      await assert.rejects(
        apply(admin, "products", id, { ...publish, confirmation: "" }),
        (e: unknown) => response(e, "CONTENT_APPROVAL"),
      );
      await assert.rejects(
        store.write(async (unit) => {
          await workflow.apply(unit, admin, "products", id, publish);
          throw new Error("intentional post-publication failure");
        }),
        /intentional post-publication failure/,
      );
      await store.read(async (u) => {
        assert.equal(
          (await u.findOneByOrFail(ContentDocument, { key: created.key })).publishedId,
          null,
        );
        assert.equal(await u.findOneBy(CatalogProduct, { id }), null);
        assert.equal(await u.findOneBy(EditorialEvent, { requestKey: publish.key }), null);
        assert.equal((await u.find(ContentMediaUsage, { where: { mediaId } })).length, 2);
      });
      const [published, blockedMedia] = await Promise.allSettled([
        apply(admin, "products", id, publish),
        mediaAction(mediaId, request("archive", 1)),
      ]);
      assert.ok(published?.status === "fulfilled" && published.value.approvalScope === "approved");
      assert.ok(
        blockedMedia?.status === "rejected" && response(blockedMedia.reason, "CONTENT_REFERENCE"),
      );
      assert.equal(
        (await store.read((u) => u.findOneByOrFail(CatalogProduct, { id }))).published,
        true,
      );
      assert.equal((await store.publicMediaMetadata(true, filename)).id, mediaId);
      const reader = new MongoCatalogReader(connection, { nodeEnv: "production" });
      const publicCatalog = new CatalogService({ read: () => reader.readFixture(runId) });
      assert.equal((await publicCatalog.detail(id, "ar")).name, body.nameAr);
      const publicProduct = await publicCatalog.detail(id, "en");
      assert.equal(publicProduct.englishName, replay.draft.body.nameEn);
      assert.equal(publicProduct.image, media.url);
      assert.deepEqual(publicProduct.packageOptions, [{ id: "p3-product-500g", label: "500 g" }]);
      report.rollbackAndMediaRace = true;

      stage = "restore a retained revision and verify legal approval";
      const restored = await apply(
        editor,
        "products",
        id,
        request("restore", 4, { revisionId: created.draft.id }),
      );
      assert.equal(restored.draft.body.nameEn, body.nameEn);
      assert.notEqual(restored.draft.id, created.draft.id);
      assert.equal(restored.published?.body.nameEn, replay.draft.body.nameEn);
      assert.deepEqual(
        (await checkHistory()).map(({ number }) => number),
        [1, 2, 5],
      );
      const privacy = await store.read((u) =>
        u.findOneByOrFail(ContentDocument, { key: "pages:privacy" }),
      );
      const reviewPrivacy = await apply(
        editor,
        "pages",
        "privacy",
        request("review", privacy.version),
      );
      await assert.rejects(
        apply(
          admin,
          "pages",
          "privacy",
          request("publish", reviewPrivacy.version, {
            approveForProduction: true,
            confirmation: "APPROVE BOTH LOCALES",
          }),
        ),
        (e: unknown) => response(e, "CONTENT_APPROVAL"),
      );
      const legalApproved = await apply(
        admin,
        "pages",
        "privacy",
        request("publish", reviewPrivacy.version, {
          approveForProduction: true,
          confirmation: "APPROVE BOTH LOCALES",
          legalApproval: "LEGAL REVIEW COMPLETE",
        }),
      );
      for (const lang of ["ar", "en"])
        assert.equal(
          ((await store.publicDocs(true, "pages", { lang }, "privacy")) as ContentBody)
            .publishedRevision,
          legalApproved.publishedId,
        );
      report.restoredWithHistoryAndLegalGate = true;

      stage = "race recipe publication against product archive";
      const recipes = JSON.parse(
        await readFile("data/recipes-baseline.json", "utf8"),
      ) as ContentBody[];
      const recipeId = "p3-linked-recipe";
      const recipe = {
        ...recipes[0],
        id: recipeId,
        slug: recipeId,
        productIds: [id],
        image: media.url,
      };
      await apply(editor, "recipes", recipeId, request("create", 0, { body: recipe }));
      await assert.rejects(store.publicDocs(false, "recipes", { lang: "ar" }, recipeId), {
        status: 404,
      });
      await apply(editor, "recipes", recipeId, request("review", 1));
      const race = await Promise.allSettled([
        apply(admin, "recipes", recipeId, request("publish", 2)),
        apply(admin, "products", id, request("archive", 5)),
      ]);
      assert.equal(race.filter((row) => row.status === "fulfilled").length, 1);
      const raceFailure = race.find((row) => row.status === "rejected");
      assert.ok(raceFailure && response(raceFailure.reason, "CONTENT_REFERENCE"));
      await store.read(async (u) => {
        const p = await u.findOneByOrFail(CatalogProduct, { id });
        const r = await u.findOneByOrFail(ContentDocument, { key: `recipes:${recipeId}` });
        assert.equal(p.published, r.publishedId !== null);
      });
      if (race[0]?.status === "fulfilled") {
        assert.equal(
          ((await store.publicDocs(false, "recipes", { lang: "en" }, recipeId)) as ContentBody)
            .slug,
          recipeId,
        );
        await assert.rejects(store.publicDocs(true, "recipes", { lang: "en" }, recipeId), {
          status: 404,
        });
        await apply(admin, "recipes", recipeId, request("unpublish", 3));
        await apply(admin, "products", id, request("archive", 5));
      }
      await assert.rejects(store.publicDocs(false, "recipes", { lang: "ar" }, recipeId), {
        status: 404,
      });
      await assert.rejects(store.publicMediaMetadata(false, filename), { status: 404 });
      await assert.rejects(publicCatalog.detail(id, "en"), { status: 404 });
      await assert.rejects(mediaAction(mediaId, request("delete", 1)), (e: unknown) =>
        response(e, "CONTENT_REFERENCE"),
      );
      assert.equal(
        (await store.read((u) => u.findOneByOrFail(ContentMedia, { id: mediaId }))).archived,
        false,
      );
      report.productRace = {
        winner: race[0]?.status === "fulfilled" ? "recipe publication" : "product archive",
        retainedMediaDeletionBlocked: true,
      };
    } catch (error) {
      const detail =
        error instanceof HttpException
          ? JSON.stringify(error.getResponse())
          : error instanceof assert.AssertionError
            ? error.message.split("\n")[0]
            : error instanceof MongoServerError
              ? `MongoDB code ${error.code}`
              : error instanceof Error
                ? error.name
                : "unknown failure";
      throw new Error(`Editorial integration failed at ${stage}: ${detail}`);
    } finally {
      try {
        if (owned.size)
          report.cleaned = await connection.run(async (db) => {
            requireCatalogTestDatabase(db);
            let collections = 0,
              records = 0;
            for (const name of owned) {
              assert.ok(expectedNames.has(name));
              records += await db.collection(name).countDocuments();
              await catalogOperation(`dropCollection owned scope ${name}`, () =>
                db.collection(name).drop(),
              );
              collections++;
            }
            return { collections, records };
          });
        if (before) {
          const after = await connection.run((db, _client, signal, ms) =>
            canonicalCatalog(db, signal, ms),
          );
          assert.deepEqual(after, before);
          report.catalogPreserved = after.counts;
        }
        await mkdir(".tmp/mongodb-content", { recursive: true });
        await writeFile(
          `.tmp/mongodb-content/integration-${runId}.json`,
          JSON.stringify(report, null, 2) + "\n",
          { flag: "wx", mode: 0o600 },
        );
        const { mysqlParity, ...remaining } = report;
        if (mysqlParity) {
          const { missingUploads, missingOriginals, ...counts } =
            mysqlParity as typeof mysqlParity &
              Awaited<ReturnType<typeof collectMySqlParity>>["media"];
          t.diagnostic(
            JSON.stringify({
              ...remaining,
              mysqlParity: {
                ...counts,
                missingUploads: missingUploads.length,
                missingOriginals: missingOriginals.length,
              },
            }),
          );
        } else t.diagnostic(JSON.stringify(remaining));
      } finally {
        await connection.onApplicationShutdown();
      }
    }
  },
);
