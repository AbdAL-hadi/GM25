import "reflect-metadata";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  copyFile,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { HttpException } from "@nestjs/common";
import { BSON, type Db } from "mongodb";
import sharp from "sharp";
import { AuthUser } from "../src/auth/auth.entities.js";
import {
  catalogCollections,
  requireCatalogTestDatabase,
} from "../src/catalog/mongo-catalog.schema.js";
import {
  ContentDocument,
  ContentMediaUsage,
  EditorialEvent,
  type ContentKind,
} from "../src/content/content.entities.js";
import { EditorialWorkflow } from "../src/content/editorial-workflow.js";
import { mysqlEditorialUnit } from "../src/content/editorial-storage.js";
import { journalNames, type EditorialJournalEvent } from "../src/content/editorial-journal.js";
import {
  historyHash,
  historyManifest,
  historyRows,
  relationshipIssues,
} from "../src/content/history-data.js";
import { captureEditorialHistory, publicOutcome } from "../src/content/history-source.js";
import { HistoryScope } from "../src/content/history-scope.js";
import { LocalMediaStorage } from "../src/content/media.service.js";
import { editorialCollections } from "../src/content/mongo-editorial.schema.js";
import { MongoEditorialStore } from "../src/content/mongo-editorial.store.js";
import { uploadJournaledMedia } from "../src/content/mongo-media-upload.js";
import { verifyRollbackSchema } from "../src/content/rollback-target.js";
import { fileEvidence } from "../src/content/rollback-files.js";
import { MongoInquiryWriter } from "../src/inquiries/mongo-inquiry-writer.js";
import { inquiryReplayHash, readReplayInquiry } from "../src/inquiries/mysql-inquiry-replay.js";
import {
  EditorialReplayConflict,
  MysqlEditorialReplay,
} from "../src/content/mysql-editorial-replay.js";
import { loadEnvironment } from "../src/config/environment.js";
import { MongoConnection } from "../src/database/mongodb/connection.js";
import { loadMongoEnvironment, testMongoSettings } from "../src/database/mongodb/settings.js";
import { startRollbackMySql } from "./fixtures/rollback-mysql.js";
import {
  rollbackClient,
  seedRollbackContent,
  seedRollbackInquiry,
  startRollbackHttp,
  uploadFixture,
  useRollbackEnvironment,
} from "./fixtures/rollback-editorial.js";

const processInput = loadMongoEnvironment();
const mysqld = processInput.VOIC_ROLLBACK_MYSQLD;
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const errorCode = (wanted: string) => (error: unknown) =>
  error instanceof HttpException && (error.getResponse() as { code?: string }).code === wanted;

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function protectedMongo(db: Db, signal: AbortSignal) {
  requireCatalogTestDatabase(db);
  const proof = {} as Record<string, { count: number; hash: string }>;
  for (const name of [
    ...Object.values(catalogCollections),
    ...Object.values(editorialCollections),
  ]) {
    const rows = await db
      .collection(name)
      .find({}, { signal, sort: { _id: 1 } })
      .toArray();
    proof[name] = { count: rows.length, hash: historyHash(rows) };
  }
  return proof;
}

async function cleanupMedia(root: string, runId: string) {
  const actual = await realpath(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!actual) return;
  const base = path.resolve(".tmp");
  assert.equal(actual, root);
  assert.ok(
    actual === path.join(base, `media-test-rollback-${runId}-before`) ||
      actual === path.join(base, `media-test-rollback-${runId}-after`) ||
      actual === path.join(base, "mongodb-rollback", runId, "media"),
  );
  await rm(actual, { recursive: true });
}

test(
  "frozen Mongo editorial journal replays with real MySQL transactions and actual uploaded bytes",
  {
    skip:
      (!mysqld || !processInput.MONGODB_TEST_URI) &&
      "VOIC_ROLLBACK_MYSQLD and MONGODB_TEST_URI are required for the native rollback rehearsal",
  },
  async (t) => {
    const runId = randomUUID().replaceAll("-", "");
    const artifacts = path.resolve(".tmp/mongodb-rollback", runId);
    await mkdir(path.dirname(artifacts), { recursive: true });
    await mkdir(artifacts);
    const report: Record<string, unknown> = { runId };
    const connection = new MongoConnection(testMongoSettings(processInput));
    let otherConnection = new MongoConnection(testMongoSettings(processInput));
    let sql: Awaited<ReturnType<typeof startRollbackMySql>> | undefined;
    let app: Awaited<ReturnType<typeof startRollbackHttp>> | undefined;
    let restoreEnvironment: (() => void) | undefined;
    let scope: HistoryScope | undefined;
    let before: Awaited<ReturnType<typeof protectedMongo>> | undefined;
    let originalHash: ReturnType<typeof historyManifest> | undefined;
    let originalFiles: Awaited<ReturnType<typeof captureEditorialHistory>>["files"] | undefined;
    const ownedMedia: string[] = [];
    let stage = "source proof and isolated native MySQL startup";
    try {
      const origin = await captureEditorialHistory();
      originalFiles = origin.files;
      const original = historyRows(origin);
      originalHash = historyManifest(original);
      assert.deepEqual(relationshipIssues(original), []);
      before = await connection.run((db, _client, signal) => protectedMongo(db, signal));
      assert.equal(
        Object.values(catalogCollections).reduce((sum, name) => sum + before![name]!.count, 0),
        48,
      );
      sql = await startRollbackMySql(mysqld!, runId, loadEnvironment());
      const first = sql.source;
      restoreEnvironment = useRollbackEnvironment(sql.env, runId);
      const earlyMediaRoot = new LocalMediaStorage().root();
      process.env.MEDIA_TEST_NAME = `rollback-${runId}-after`;
      const targetMediaRoot = await new LocalMediaStorage().rootReady();
      ownedMedia.push(earlyMediaRoot, targetMediaRoot);
      process.env.MEDIA_TEST_NAME = `rollback-${runId}-before`;
      const fileRoots = { source: earlyMediaRoot, target: targetMediaRoot };
      const replay = new MysqlEditorialReplay(first, runId, fileRoots);
      await assert.rejects(replay.initialize(), /StaffSecurity migration/);
      await first.runMigrations();
      const [{ uuid }] = await first.query("SELECT @@server_uuid AS uuid");
      await assert.rejects(
        verifyRollbackSchema(first, sql.env.dbDatabase, uuid),
        /rollback_editorial_checkpoint/,
      );
      await replay.initialize();
      const targetSchema = await verifyRollbackSchema(first, sql.env.dbDatabase, uuid);
      assert.equal(targetSchema.nullableRequestIds, 2);
      await assert.rejects(
        verifyRollbackSchema(first, sql.env.dbDatabase, randomUUID()),
        /identity mismatch/,
      );
      const fixture = await seedRollbackContent(first, original);

      stage = "authenticated HTTP upload, receipts, and inquiry projection";
      app = await startRollbackHttp();
      const staff = rollbackClient(app.url);
      await staff.login(fixture.email, fixture.password);
      const inquiryMedia = await uploadFixture(staff, "#345678");
      const retainedMedia = await uploadFixture(staff, "#a67024");
      await app.app.close();
      app = undefined;
      const inquiryId = await seedRollbackInquiry(
        first,
        fixture.customerId,
        original,
        inquiryMedia.media.url,
      );
      const snapshot = await captureEditorialHistory();
      const baseline = historyRows(snapshot);
      const uploadIds = new Set([inquiryMedia.media.id, retainedMedia.media.id]);
      assert.equal(baseline.events.length, 2);
      assert.ok(
        baseline.events.every(
          (row) =>
            row.action === "upload" &&
            uploadIds.has(row.revisionId) &&
            typeof row.requestId === "string",
        ),
      );
      assert.equal(baseline.inquiries[0]?.id, inquiryId);
      assert.equal(baseline.inquiryHistory.length, 1);
      assert.deepEqual(baseline.lines[0]?.mediaUrls, [inquiryMedia.media.url]);
      assert.deepEqual(relationshipIssues(baseline), []);
      assert.equal(
        snapshot.files.filter(
          ({ mediaId, state }) => uploadIds.has(mediaId) && state === "readable",
        ).length,
        2,
      );
      const shadowMedia = path.join(artifacts, "media");
      await mkdir(shadowMedia);
      ownedMedia.push(shadowMedia);
      const uploaded = [inquiryMedia, retainedMedia];
      for (const { media, bytes } of uploaded) {
        const scoped = path.join(shadowMedia, media.filename!);
        await copyFile(path.join(earlyMediaRoot, media.filename!), scoped, constants.COPYFILE_EXCL);
        assert.equal(sha256(await readFile(scoped)), sha256(bytes));
      }

      stage = "initialize owned MongoDB rehearsal journal and baseline";
      scope = new HistoryScope(runId, historyHash(baseline), true);
      await connection.run((db, _client, signal, timeout) =>
        scope!.initialize(db, signal, timeout),
      );
      await connection.run((db, client, signal) =>
        scope!.seedJournalBaseline(db, client, signal, baseline),
      );
      const mongoRows = () =>
        connection.run((db, client, signal) => scope!.read(db, client, signal));
      assert.deepEqual(historyManifest(await mongoRows()), historyManifest(baseline));
      const names = journalNames(runId);
      const store = new MongoEditorialStore(connection, runId, {
        useInquiryReferences: true,
        rollbackJournal: true,
      });
      const workflow = new EditorialWorkflow();
      const operation = (target: string, input: Record<string, any>) => ({
        actorId: fixture.actor.id,
        requestKey: input.key,
        fingerprint: workflow.fingerprint(target, input),
        ...(input.approveForProduction
          ? {
              approval: {
                bothLocales: input.confirmation === "APPROVE BOTH LOCALES",
                legal: input.legalApproval === "LEGAL REVIEW COMPLETE",
              },
            }
          : {}),
      });
      const action = (kind: ContentKind, id: string, input: Record<string, any>) =>
        store.write(
          (unit) => workflow.apply(unit, fixture.actor, kind, id, input, randomUUID()),
          operation(`${kind}:${id}`, input),
        );
      const mediaAction = (id: string, input: Record<string, any>) =>
        store.write(
          (unit) => workflow.changeMedia(unit, fixture.actor, id, input, randomUUID()),
          operation(`media:${id}`, input),
        );
      const request = (name: string, version: number, extra: Record<string, unknown> = {}) => ({
        action: name,
        version,
        key: randomUUID(),
        ...extra,
      });
      await assert.rejects(
        mediaAction(inquiryMedia.media.id, request("archive", 1)),
        errorCode("CONTENT_REFERENCE"),
      );

      stage = "atomic MongoDB journal insertion failure and subsequent edit";
      const product = snapshot.documents.find(
        (row) =>
          row.kind === "products" &&
          row.publishedId &&
          snapshot.catalog.published.development.packages.some((pack) => pack.productId === row.id),
      )!;
      const draft = snapshot.revisions.find((row) => row.id === product.draftId)!;
      const save = request("save", product.version, {
        body: { ...draft.body, image: retainedMedia.media.url },
      });
      const failedJournal = {
        actorId: randomUUID(),
        requestKey: randomUUID(),
        fingerprint: "a".repeat(64),
        id: randomUUID(),
        sequence: 1,
        recordedAt: new Date(),
        changes: [],
      };
      await connection.run((db) => db.collection(names.journal).insertOne(failedJournal));
      await assert.rejects(action("products", product.id, save), errorCode("CONTENT_UNIQUE"));
      assert.deepEqual(historyManifest(await mongoRows()), historyManifest(baseline));
      await connection.run(async (db) => {
        const fence = await db.collection(names.fence).findOne({ key: "rollback" });
        assert.equal(fence?.sequence, 0);
        assert.equal(
          (await db.collection(names.journal).deleteOne({ id: failedJournal.id })).deletedCount,
          1,
        );
      });
      const saved = await action("products", product.id, save);
      assert.equal((await action("products", product.id, save)).draftId, saved.draftId);
      await assert.rejects(
        action("products", product.id, { ...save, body: draft.body }),
        errorCode("IDEMPOTENCY_CONFLICT"),
      );
      const usage = await store.read((unit) =>
        unit.find(ContentMediaUsage, { where: { mediaId: retainedMedia.media.id } }),
      );
      assert.equal(usage[0]?.revisionId, saved.draftId);
      await assert.rejects(
        mediaAction(retainedMedia.media.id, request("delete", 1)),
        errorCode("CONTENT_REFERENCE"),
      );

      stage = "publish in MongoDB and preserve legal review";
      const reviewed = await action("products", product.id, request("review", saved.version));
      const published = await action("products", product.id, request("publish", reviewed.version));
      assert.equal(
        (await store.publicMediaMetadata(false, retainedMedia.media.filename!)).url,
        retainedMedia.media.url,
      );
      await mediaAction(
        retainedMedia.media.id,
        request("save", 1, { altAr: "وسيط محفوظ", altEn: "Retained fixture" }),
      );
      const privacy = snapshot.documents.find((row) => row.key === "pages:privacy")!;
      const legalReview = await action("pages", privacy.id, request("review", privacy.version));
      await assert.rejects(
        action(
          "pages",
          privacy.id,
          request("publish", legalReview.version, {
            approveForProduction: true,
            confirmation: "APPROVE BOTH LOCALES",
          }),
        ),
        errorCode("CONTENT_APPROVAL"),
      );
      await action(
        "pages",
        privacy.id,
        request("publish", legalReview.version, {
          approveForProduction: true,
          confirmation: "APPROVE BOTH LOCALES",
          legalApproval: "LEGAL REVIEW COMPLETE",
        }),
      );
      const restored = await action(
        "products",
        product.id,
        request("restore", published.version, { revisionId: draft.id }),
      );
      assert.notEqual(restored.draftId, draft.id);
      assert.equal(restored.published?.id, saved.draftId);

      stage = "journal new media and inquiry after baseline";
      const png = await sharp({
        create: { width: 20, height: 20, channels: 3, background: "#125e93" },
      })
        .png()
        .toBuffer();
      const uploadInput = {
        key: randomUUID(),
        filename: "journal.png",
        data: png.toString("base64"),
        altAr: "وسيط جديد",
        altEn: "Journal fixture",
      };
      const newPublic = await uploadJournaledMedia(
        store,
        new LocalMediaStorage(),
        fixture.actor,
        uploadInput,
        randomUUID(),
      );
      assert.equal(
        (await uploadJournaledMedia(store, new LocalMediaStorage(), fixture.actor, uploadInput)).id,
        newPublic.id,
      );
      const newPrivate = await uploadJournaledMedia(
        store,
        new LocalMediaStorage(),
        fixture.actor,
        { ...uploadInput, key: randomUUID() },
        randomUUID(),
      );
      const withNewMedia = await action(
        "products",
        product.id,
        request("save", restored.version, {
          body: {
            ...draft.body,
            image: newPublic.url,
            descriptionEn: `${draft.body.descriptionEn} Reference ${newPrivate.url}`,
          },
        }),
      );
      const newReview = await action(
        "products",
        product.id,
        request("review", withNewMedia.version),
      );
      const newPublish = await action(
        "products",
        product.id,
        request("publish", newReview.version),
      );

      const inquiryConfig = {
        production: false,
        staffWrites: true,
        inbox: "rollback-company@example.test",
      };
      const inquiries = new MongoInquiryWriter(store, inquiryConfig);
      const customer = await first.manager.findOneByOrFail(AuthUser, { id: fixture.customerId });
      const employee = await first.manager.findOneByOrFail(AuthUser, { id: fixture.actor.id });
      const create = {
        type: "create" as const,
        input: { creationKey: randomUUID(), lang: "en" as const },
      };
      const created = await inquiries.apply(customer, create);
      const newInquiryId = created.id;
      assert.equal((await inquiries.apply(customer, create)).id, created.id);
      await assert.rejects(
        inquiries.apply(customer, { ...create, input: { ...create.input, lang: "ar" } }),
        errorCode("IDEMPOTENCY_CONFLICT"),
      );
      const pack = snapshot.catalog.published.development.packages.find(
        (pack) => pack.productId === product.id,
      )!;
      const item = {
        productId: pack.productId,
        packageId: pack.id,
        quantity: 2,
        unit: "packages" as const,
        requirements: "A rollback-only order",
      };
      const firstSave = {
        type: "save" as const,
        id: newInquiryId,
        key: randomUUID(),
        input: { revision: 1, lang: "en" as const, fields: created.record.fields, items: [item] },
      };
      const savedInquiry = await inquiries.apply(customer, firstSave);
      const secondSave = {
        ...firstSave,
        key: randomUUID(),
        input: { ...firstSave.input, revision: 2, items: [{ ...item, quantity: 3 }] },
      };
      const changedInquiry = await inquiries.apply(customer, secondSave);
      assert.notEqual(changedInquiry.lines[0]?.id, savedInquiry.lines[0]?.id);
      const sent = await inquiries.apply(customer, {
        type: "submit",
        id: newInquiryId,
        input: { key: randomUUID(), revision: 3 },
      });
      assert.equal(sent.record.status, "submitted");
      assert.ok(sent.lines[0]?.snapshot?.description.includes(newPrivate.url));
      await assert.rejects(
        mediaAction(newPrivate.id, request("archive", 1)),
        errorCode("CONTENT_REFERENCE"),
      );

      stage = "race an in-flight inquiry update against freeze on a different client";
      const entered = latch(),
        release = latch();
      const paused = new (class extends MongoEditorialStore {
        override writeInquiry(
          ...[identity, id, type, mutate]: Parameters<MongoEditorialStore["writeInquiry"]>
        ) {
          return super.writeInquiry(identity, id, type, async (current, catalog) => {
            const changed = await mutate(current, catalog);
            entered.resolve();
            await release.promise;
            return changed;
          });
        }
      })(otherConnection, runId, { useInquiryReferences: true, rollbackJournal: true });
      const status = new MongoInquiryWriter(paused, inquiryConfig).apply(employee, {
        type: "status",
        id: newInquiryId,
        input: {
          key: randomUUID(),
          revision: sent.record.revision,
          status: "under_review",
          text: "Fixture under review",
        },
        requestId: randomUUID(),
      });
      await Promise.race([entered.promise, status]);
      let frozen = false;
      const freezing = store.freezeWrites().then((fence) => {
        frozen = true;
        return fence;
      });
      void freezing.catch(() => {});
      try {
        await delay(100);
        assert.equal(frozen, false);
      } finally {
        release.resolve();
      }
      const [finalInquiry, fence] = await Promise.all([status, freezing]);
      assert.equal(fence.state, "frozen");
      assert.equal(finalInquiry.record.status, "under_review");
      await otherConnection.onApplicationShutdown();
      otherConnection = new MongoConnection(testMongoSettings(processInput));
      const restarted = new MongoEditorialStore(otherConnection, runId, {
        useInquiryReferences: true,
        rollbackJournal: true,
      });
      assert.equal((await restarted.freezeWrites()).sequence, fence.sequence);
      await assert.rejects(
        connection.run((db, client, signal) =>
          client.withSession((session) =>
            session.withTransaction(() => scope!.lockLegacyImport(db, session, signal)),
          ),
        ),
        /Legacy import cannot write/,
      );
      await assert.rejects(
        new MongoInquiryWriter(restarted, inquiryConfig).apply(employee, {
          type: "status",
          id: newInquiryId,
          input: {
            key: randomUUID(),
            revision: finalInquiry.record.revision,
            status: "responded",
            text: "Too late",
          },
        }),
        errorCode("EDITORIAL_WRITES_FROZEN"),
      );
      await assert.rejects(
        uploadJournaledMedia(restarted, new LocalMediaStorage(), fixture.actor, {
          ...uploadInput,
          key: randomUUID(),
        }),
        errorCode("EDITORIAL_WRITES_FROZEN"),
      );
      await assert.rejects(
        action("products", product.id, request("archive", newPublish.version)),
        errorCode("EDITORIAL_WRITES_FROZEN"),
      );
      await assert.rejects(
        new MongoEditorialStore(connection, runId).write(async () => null),
        errorCode("EDITORIAL_JOURNAL_REQUIRED"),
      );
      const events = await connection.run((db) =>
        db
          .collection<EditorialJournalEvent>(names.journal)
          .find({}, { projection: { _id: 0 }, sort: { sequence: 1 } })
          .toArray(),
      );
      assert.equal(events.length, 17);
      assert.equal(events.length, fence.sequence);
      assert.equal(events.at(-1)?.inquiry?.type, "status");
      const expected = await mongoRows();
      assert.deepEqual(relationshipIssues(expected), []);
      const journalFile = path.join(artifacts, "frozen-journal.ejson");
      await writeFile(journalFile, BSON.EJSON.stringify(events, null, 2, { relaxed: false }), {
        flag: "wx",
        mode: 0o600,
      });
      const queue = BSON.EJSON.parse(
        await readFile(journalFile, "utf8"),
      ) as EditorialJournalEvent[];
      const checkpoint = async (db: typeof first) =>
        (await db.query("SELECT appliedSequence FROM rollback_editorial_checkpoint"))[0]
          .appliedSequence;
      const sqlRows = async () => historyRows(await captureEditorialHistory());

      stage = "real SQL conflict and failure inside transaction";
      await replay.freezeAt(fence.sequence);
      await assert.rejects(() => replay.replay(queue[1]!), /sequence has a gap/);
      await first.manager.update(
        ContentDocument,
        { key: product.key },
        { version: product.version + 100 },
      );
      const divergent = historyManifest(await sqlRows());
      await assert.rejects(() => replay.replay(queue[0]!), EditorialReplayConflict);
      assert.deepEqual(historyManifest(await sqlRows()), divergent);
      assert.equal(await checkpoint(first), 0);
      await first.manager.update(
        ContentDocument,
        { key: product.key },
        { version: product.version },
      );
      // A real uniqueness violation happens in the checkpoint ledger after all domain rows were written and verified.
      const blocker = randomUUID();
      await first.query(
        "INSERT INTO rollback_editorial_applied (sequence,operationId,eventHash) VALUES (1,?,?)",
        [blocker, "b".repeat(64)],
      );
      await assert.rejects(
        () => replay.replay(queue[0]!),
        (error: unknown) =>
          !!error && typeof error === "object" && "code" in error && error.code === "ER_DUP_ENTRY",
      );
      assert.deepEqual(historyManifest(await sqlRows()), historyManifest(baseline));
      assert.equal(await checkpoint(first), 0);
      await first.query(
        "DELETE FROM rollback_editorial_applied WHERE sequence=1 AND operationId=?",
        [blocker],
      );
      assert.equal(await replay.replay(queue[0]!), "applied");
      assert.equal(await checkpoint(first), 1);

      stage = "resume across MySQL connection restart";
      await first.destroy();
      const second = await sql.connect();
      const resumed = new MysqlEditorialReplay(second, runId, fileRoots);
      await resumed.initialize();
      assert.equal(await checkpoint(second), 1);
      assert.equal(await resumed.replay(queue[0]!), "already-applied");
      stage = "replay while MongoDB is frozen";
      const during = await Promise.allSettled([
        resumed.replay(queue[1]!),
        action("products", product.id, request("archive", restored.version)),
      ]);
      assert.ok(during[0]?.status === "fulfilled" && during[0].value === "applied");
      assert.ok(
        during[1]?.status === "rejected" && errorCode("EDITORIAL_WRITES_FROZEN")(during[1].reason),
      );
      for (const event of queue.slice(2)) {
        stage = `replay event ${event.sequence}`;
        const media = event.changes.find((change) => change.kind === "media");
        if (media?.before) {
          const receipt = event.changes.find((change) => change.kind === "events")!;
          const beforeRejected = historyManifest(await sqlRows());
          for (const reference of [
            baseline.media.find((row) => row.id === inquiryMedia.media.id)!,
            media.before!,
          ]) {
            const archive = {
              ...event,
              changes: [
                {
                  ...media,
                  key: reference.id,
                  before: reference,
                  after: { ...reference, archived: true, version: reference.version + 1 },
                },
                {
                  ...receipt,
                  after: { ...receipt.after, action: "archive", target: `media:${reference.id}` },
                },
              ],
            };
            await assert.rejects(
              () => resumed.replay(archive),
              /Cannot archive or delete referenced media/,
            );
            assert.equal(await checkpoint(second), event.sequence - 1);
          }
          assert.deepEqual(historyManifest(await sqlRows()), beforeRejected);
        }
        if (event.files?.[0] && event.files[0].filename === newPublic.filename) {
          const file = event.files[0];
          const sourceFile = path.join(earlyMediaRoot, file.filename);
          const hidden = `${sourceFile}.test-hidden`;
          const targetFile = path.join(targetMediaRoot, file.filename);
          const beforeFileFailure = historyManifest(await sqlRows());
          await rename(sourceFile, hidden);
          try {
            await assert.rejects(() => resumed.replay(event), { code: "ENOENT" });
          } finally {
            await rename(hidden, sourceFile);
          }
          assert.equal(await checkpoint(second), event.sequence - 1);
          await writeFile(targetFile, "wrong bytes", { flag: "wx" });
          try {
            await assert.rejects(() => resumed.replay(event), /recorded fingerprint/);
          } finally {
            await unlink(targetFile);
          }
          await second.query(
            "INSERT INTO rollback_editorial_applied (sequence,operationId,eventHash) VALUES (?,?,?)",
            [event.sequence, blocker, "b".repeat(64)],
          );
          await assert.rejects(() => resumed.replay(event), { code: "ER_DUP_ENTRY" });
          assert.equal(await checkpoint(second), event.sequence - 1);
          assert.deepEqual(historyManifest(await sqlRows()), beforeFileFailure);
          assert.equal(sha256(await readFile(targetFile)), file.sha256);
          await second.query(
            "DELETE FROM rollback_editorial_applied WHERE sequence=? AND operationId=?",
            [event.sequence, blocker],
          );
          await rename(sourceFile, hidden);
          try {
            assert.equal(await resumed.replay(event), "applied");
          } finally {
            await rename(hidden, sourceFile);
          }
          continue;
        }
        if (event.approval?.legal) {
          const beforeRejected = historyManifest(await sqlRows());
          await assert.rejects(
            () => resumed.replay({ ...event, approval: { bothLocales: true, legal: false } }),
            /applicable legal approval/,
          );
          assert.deepEqual(historyManifest(await sqlRows()), beforeRejected);
          assert.equal(await checkpoint(second), event.sequence - 1);
        }
        if (event.inquiry?.type === "status") {
          const readInquiry = () =>
            second.transaction((manager) => readReplayInquiry(manager, newInquiryId));
          const beforeStatus = inquiryReplayHash(await readInquiry());
          await second.query(
            "INSERT INTO rollback_editorial_applied (sequence,operationId,eventHash) VALUES (?,?,?)",
            [event.sequence, blocker, "b".repeat(64)],
          );
          await assert.rejects(() => resumed.replay(event), { code: "ER_DUP_ENTRY" });
          assert.equal(inquiryReplayHash(await readInquiry()), beforeStatus);
          assert.equal(await checkpoint(second), event.sequence - 1);
          await second.query(
            "DELETE FROM rollback_editorial_applied WHERE sequence=? AND operationId=?",
            [event.sequence, blocker],
          );
        }
        assert.equal(await resumed.replay(event), "applied");
      }
      stage = "verify final MySQL state and receipts";
      for (const event of queue) assert.equal(await resumed.replay(event), "already-applied");
      assert.equal(await checkpoint(second), fence.sequence);
      const replayed = await captureEditorialHistory();
      assert.deepEqual(historyManifest(historyRows(replayed)), historyManifest(expected));
      let publicParity = 0;
      for (const { production, kind, query, id, result } of replayed.publicCases) {
        assert.deepEqual(
          await publicOutcome(() => store.publicDocs(production, kind, query, id)),
          result,
        );
        publicParity++;
      }
      const replayedReceipt = await second.manager.findBy(EditorialEvent, { requestKey: save.key });
      assert.equal(replayedReceipt.length, 1);
      assert.equal(
        replayedReceipt[0]?.requestId,
        expected.events.find((row) => row.requestKey === save.key)?.requestId,
      );
      assert.equal(
        await second.manager.count(EditorialEvent),
        2 + events.filter((event) => !event.inquiry).length,
      );
      const writtenInquiry = await second.transaction((manager) =>
        readReplayInquiry(manager, newInquiryId),
      );
      assert.equal(inquiryReplayHash(writtenInquiry), inquiryReplayHash(finalInquiry));
      assert.equal(writtenInquiry?.lines[0]?.quantity, "3.000");
      assert.equal(writtenInquiry?.actions.length, 1);
      assert.equal(writtenInquiry?.audits.length, 1);
      assert.equal(writtenInquiry?.notifications.length, 3);
      assert.ok(writtenInquiry?.notifications.every((row) => row.state === "pending"));
      assert.equal(
        await mysqlEditorialUnit(second.manager).hasInquiryMediaReference(newPrivate.url),
        true,
      );

      stage = "restore isolated upload files";
      process.env.MEDIA_TEST_NAME = `rollback-${runId}-after`;
      const restoredMediaRoot = new LocalMediaStorage().root();
      assert.equal(restoredMediaRoot, targetMediaRoot);
      for (const { media } of uploaded)
        await copyFile(
          path.join(shadowMedia, media.filename!),
          path.join(restoredMediaRoot, media.filename!),
          constants.COPYFILE_EXCL,
        );
      const files = [
        ...uploaded.map(({ media, bytes }) => fileEvidence(media.filename!, bytes)),
        ...events.flatMap((event) => event.files ?? []),
      ];
      assert.equal(await resumed.verifyFiles(files), 4);
      const missingAfterReplay = path.join(targetMediaRoot, newPrivate.filename!);
      await unlink(missingAfterReplay);
      await assert.rejects(resumed.verifyFiles(files), { code: "ENOENT" });
      const previouslyAppliedUpload = queue.find(
        (event) => event.files?.[0]?.filename === newPrivate.filename,
      )!;
      assert.equal(await resumed.replay(previouslyAppliedUpload), "already-applied");
      assert.equal(await resumed.verifyFiles(files), 4);
      stage = "read restored upload files through HTTP";
      app = await startRollbackHttp();
      staff.moveTo(app.url);
      for (const { media, bytes } of uploaded) {
        assert.equal(
          sha256((await staff.call(`/staff/content/media/${media.id}/preview`)) as Buffer),
          sha256(bytes),
        );
      }
      const anonymous = rollbackClient(app.url);
      const [publicProof, privateProof] = [newPublic, newPrivate].map((media) =>
        events
          .flatMap((event) => event.files ?? [])
          .find((file) => file.filename === media.filename)!,
      );
      assert.equal(
        sha256((await anonymous.call(newPublic.url.slice("/api/v1".length))) as Buffer),
        publicProof!.sha256,
      );
      assert.equal(
        sha256((await staff.call(`/staff/content/media/${newPrivate.id}/preview`)) as Buffer),
        privateProof!.sha256,
      );
      await anonymous.call(newPrivate.url.slice("/api/v1".length), undefined, 404);
      await anonymous.call(inquiryMedia.media.url.slice("/api/v1".length), undefined, 404);
      report.results = {
        journalEvents: events.length,
        journalRollback: true,
        mysqlRollback: true,
        resumedAfter: 1,
        mysqlFinalSequence: fence.sequence,
        repeatedEvents: events.length,
        versionConflict: true,
        frozenDuringReplay: true,
        originalRecords: Object.values(originalHash).reduce((sum, row) => sum + row.count, 0),
        originalReadableFiles: originalFiles.filter(({ state }) => state === "readable").length,
        finalCounts: Object.fromEntries(
          Object.entries(historyManifest(expected)).map(([kind, { count }]) => [kind, count]),
        ),
        fixtureInquiry: 1,
        fixtureInquiryLines: 1,
        fixtureInquiryHistory: 1,
        fixtureUploadReceipts: baseline.events.length,
        finalReceipts: expected.events.length,
        replayedStateMatchesMongo: true,
        publicParity,
        uploadsByteVerified: uploaded.length,
        journalUploadsVerified: 2,
        inFlightInquiryBeforeFence: true,
        inquiryReplayed: {
          lines: writtenInquiry?.lines.length,
          history: writtenInquiry?.history.length,
          actions: writtenInquiry?.actions.length,
          audit: writtenInquiry?.audits.length,
          messages: writtenInquiry?.messages.length,
          queued: writtenInquiry?.notifications.length,
        },
        missingFileAndCopyConflictRejected: true,
        fileCopyResumedAfterSqlFailure: true,
        inquiryStatusRolledBackWithReceiptAndOutbox: true,
        targetSchema,
      };
    } catch (error) {
      const safe = error instanceof Error ? (error.message.split("\n")[0] ?? "unknown") : "unknown";
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      const safeCode =
        typeof code === "string" && /^[A-Z0-9_]{2,40}$/.test(code) ? ` (${code})` : "";
      report.failedStage = stage;
      // Withhold raw SQL, driver messages and configuration when an integration step fails.
      throw new Error(
        `Rollback rehearsal failed during ${stage}: ${/^(Disposable MySQL|Unexpected HTTP|MySQL rollback|MySQL diverged|MySQL did not preserve|Apply the existing)/.test(safe) ? safe : error instanceof Error ? error.name : "unknown"}${safeCode}`,
      );
    } finally {
      try {
        await app?.app.close();
        restoreEnvironment?.();
        if (scope) {
          const removed = Object.values(
            await connection.run((db, _client, signal) => scope!.cleanup(db, signal)),
          );
          report.cleanMongo = {
            collections: removed.length,
            rows: removed.reduce((sum, count) => sum + count, 0),
          };
        }
        if (before)
          assert.deepEqual(
            await connection.run((db, _client, signal) => protectedMongo(db, signal)),
            before,
          );
        if (originalHash) {
          const finalSource = await captureEditorialHistory();
          assert.deepEqual(historyManifest(historyRows(finalSource)), originalHash);
          assert.deepEqual(finalSource.files, originalFiles);
        }
        report.sourceAndCatalogPreserved = !!(before && originalHash);
      } finally {
        try {
          await sql?.close();
          for (const root of ownedMedia) await cleanupMedia(root, runId);
        } finally {
          await Promise.all([
            connection.onApplicationShutdown(),
            otherConnection.onApplicationShutdown(),
          ]);
        }
      }
      await writeFile(path.join(artifacts, "result.json"), JSON.stringify(report, null, 2) + "\n", {
        flag: "wx",
        mode: 0o600,
      });
      t.diagnostic(JSON.stringify(report));
    }
  },
);
