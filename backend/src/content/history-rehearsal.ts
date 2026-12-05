import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BSON, type Db, type MongoClient } from "mongodb";
import { catalogCollections, requireCatalogTestDatabase } from "../catalog/mongo-catalog.schema.js";
import { MongoConnection } from "../database/mongodb/connection.js";
import { loadMongoEnvironment, testMongoSettings } from "../database/mongodb/settings.js";
import { EditorialWorkflow, type EditorialActor } from "./editorial-workflow.js";
import {
  historyHash,
  historyKinds,
  historyManifest,
  historyRows,
  relationshipIssues,
  type HistoryRows,
  type HistorySnapshot,
} from "./history-data.js";
import { captureHistoryChanges, reconcileHistoryChanges } from "./history-rollback.js";
import { HistoryScope, historyDiff } from "./history-scope.js";
import { captureEditorialHistory, publicOutcome } from "./history-source.js";
import { editorialCollections } from "./mongo-editorial.schema.js";
import { MongoEditorialStore } from "./mongo-editorial.store.js";

class RehearsalError extends Error {}
const localRoot = ".tmp/mongodb-history";
const batchSize = 20;
const commands = ["export", "plan", "apply-one", "apply", "verify", "rollback-test", "cleanup"];

async function writeArtifact(directory: string, file: string, value: unknown) {
  await writeFile(
    join(directory, file),
    BSON.EJSON.stringify(value, null, 2, { relaxed: false }) + "\n",
    { flag: "wx", mode: 0o600 },
  );
}

async function readArtifact<T>(directory: string, file: string): Promise<T> {
  return BSON.EJSON.parse(await readFile(join(directory, file), "utf8")) as T;
}

async function report(directory: string, name: string, result: object) {
  await writeArtifact(directory, `${name}-${randomUUID()}.json`, result);
}

function summarize(snapshot: HistorySnapshot, rows: HistoryRows) {
  return {
    records: Object.fromEntries(historyKinds.map((kind) => [kind, rows[kind].length])),
    published: snapshot.documents.filter((doc) => doc.publishedId).length,
    awaitingReview: snapshot.documents.filter((doc) => doc.reviewId).length,
    approved: snapshot.documents.filter((doc) => doc.approvalScope === "approved").length,
    inquiriesWithMedia: snapshot.lines.filter((line) => line.mediaUrls.length).length,
    files: {
      readable: snapshot.files.filter((file) => file.state === "readable").length,
      unavailable: snapshot.files.filter((file) => file.state !== "readable"),
    },
    omittedInquiryRows: snapshot.omittedInquiryRows,
    sourceGaps: snapshot.sourceGaps,
  };
}

async function protectedMongo(db: Db, client: MongoClient, signal: AbortSignal) {
  requireCatalogTestDatabase(db);
  const existing = new Set(
    (await db.listCollections({}, { nameOnly: true, signal }).toArray()).map(({ name }) => name),
  );
  return client.withSession({ snapshot: true }, async (session) => {
    const result: Record<string, { count: number; sha256: string } | null> = {};
    for (const name of [
      ...Object.values(catalogCollections),
      ...Object.values(editorialCollections),
    ]) {
      if (!existing.has(name)) {
        result[name] = null;
        continue;
      }
      const rows = await db
        .collection(name)
        .find({}, { session, signal, sort: { _id: 1 } })
        .toArray();
      result[name] = { count: rows.length, sha256: historyHash(rows) };
    }
    return result;
  });
}

async function mongoProof(directory: string, connection: MongoConnection, establish = false) {
  const current = await connection.run((db, client, signal) => protectedMongo(db, client, signal));
  try {
    const previous = await readArtifact(directory, "protected-mongodb.json");
    if (historyHash(current) !== historyHash(previous))
      throw new RehearsalError(
        "Existing MongoDB catalog or editorial content changed since rehearsal baseline.",
      );
  } catch (error) {
    if (!establish || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await writeArtifact(directory, "protected-mongodb.json", current);
  }
  return Object.fromEntries(
    Object.entries(current).map(([name, state]) => [name, state?.count ?? null]),
  );
}

async function comparePublic(snapshot: HistorySnapshot, store: MongoEditorialStore) {
  const mismatches: number[] = [];
  for (const [index, item] of snapshot.publicCases.entries()) {
    const result = await publicOutcome(() =>
      store.publicDocs(item.production, item.kind, item.query, item.id),
    );
    if (historyHash(result) !== historyHash(item.result)) mismatches.push(index + 1);
  }
  return { checks: snapshot.publicCases.length, mismatches };
}

async function verify(
  directory: string,
  snapshot: HistorySnapshot,
  source: HistoryRows,
  connection: MongoConnection,
  scope: HistoryScope,
  store: MongoEditorialStore,
) {
  const target = await connection.run((db, client, signal) => scope.read(db, client, signal));
  const diff = historyDiff(source, target);
  const relationships = relationshipIssues(target);
  const missing = Object.fromEntries(historyKinds.map((kind) => [kind, diff.missing[kind].length]));
  const matched =
    !diff.conflicts.length && !Object.values(missing).some(Boolean) && !relationships.length;
  const publicView = matched ? await comparePublic(snapshot, store) : null;
  const result = {
    source: historyManifest(source),
    target: historyManifest(target),
    missing,
    matched: diff.matched,
    conflicts: diff.conflicts,
    relationships,
    publicView,
  };
  await report(directory, "verification", result);
  if (!matched || !publicView || publicView.mismatches.length)
    throw new RehearsalError("History or public views differ. See the local verification report.");
  return { matched: diff.matched, publicView, relationshipIssues: 0 };
}

async function apply(
  directory: string,
  source: HistoryRows,
  connection: MongoConnection,
  scope: HistoryScope,
  oneBatch: boolean,
) {
  await mongoProof(directory, connection, true);
  const plan = historyDiff(
    source,
    await connection.run((db, client, signal) => scope.read(db, client, signal)),
  );
  if (plan.conflicts.length) {
    await report(directory, "conflicts", { conflicts: plan.conflicts });
    throw new RehearsalError(
      "Existing rehearsal records conflict. Nothing was overwritten. See the local conflict report.",
    );
  }
  await connection.run((db, _client, signal, maxTimeMS) => scope.initialize(db, signal, maxTimeMS));
  const counts = Object.fromEntries(historyKinds.map((kind) => [kind, 0]));
  let batches = 0;
  for (const kind of historyKinds) {
    const pending = plan.missing[kind];
    for (let offset = 0; offset < pending.length; offset += batchSize) {
      if (oneBatch && batches) break;
      const rows = pending.slice(offset, offset + batchSize);
      const count = await connection.run(async (db, client, signal, maxTimeMS) => {
        requireCatalogTestDatabase(db);
        const existing = await scope.existing(db, signal);
        if (!existing.has(scope.names[kind]))
          throw new RehearsalError("Target collection disappeared before the batch.");
        const collection = db.collection(scope.names[kind]);
        return client.withSession((session) =>
          session.withTransaction(
            async () => {
              signal.throwIfAborted();
              await scope.lockLegacyImport(db, session, signal);
              const current = await collection
                .find({}, { session, signal, projection: { _id: 0 } })
                .toArray();
              const verification = historyDiff(source, { ...source, [kind]: current });
              if (verification.conflicts.length)
                throw new RehearsalError("A rehearsal record diverged during import.");
              const outstanding = new Set(
                verification.missing[kind].map((row) => historyHash(row)),
              );
              const next = rows.filter((row) => outstanding.has(historyHash(row)));
              if (!next.length) return 0;
              return (await collection.insertMany(next, { session, forceServerObjectId: true }))
                .insertedCount;
            },
            {
              readConcern: { level: "snapshot" },
              writeConcern: { w: "majority" },
              maxCommitTimeMS: maxTimeMS,
            },
          ),
        );
      });
      counts[kind] = (counts[kind] ?? 0) + count;
      batches++;
    }
  }
  const result = {
    inserted: counts,
    alreadyMatched: plan.matched,
    batches,
    mode: oneBatch ? "one batch; resume with apply" : "complete",
  };
  await report(directory, "import", result);
  return result;
}

type RollbackPlan = {
  actor: EditorialActor;
  pageId: string;
  version: number;
  revisionId: string;
  saveKey: string;
  restoreKey: string;
};

async function verifySource(source: HistoryRows) {
  const current = await captureEditorialHistory();
  if (historyHash(historyManifest(source)) !== historyHash(historyManifest(historyRows(current))))
    throw new RehearsalError(
      "MySQL changed since snapshot. Freeze and reconcile before claiming rollback.",
    );
  return true;
}

async function rollback(
  directory: string,
  snapshot: HistorySnapshot,
  source: HistoryRows,
  connection: MongoConnection,
  scope: HistoryScope,
  store: MongoEditorialStore,
) {
  const existing = await connection.run((db, _client, signal) => scope.existing(db, signal));
  if (existing.size !== scope.plan.length)
    throw new RehearsalError("Rollback rehearsal requires all owned history collections.");
  let plan: RollbackPlan;
  try {
    plan = await readArtifact(directory, "rollback-plan.json");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await verify(directory, snapshot, source, connection, scope, store);
    const page = snapshot.documents.find(
      (doc) => doc.key === "pages:privacy" && doc.publishedId && !doc.archived,
    );
    if (!page)
      throw new RehearsalError("The rollback fixture needs the existing published privacy page.");
    plan = {
      actor: { id: randomUUID(), role: "administrator", emailVerifiedAt: new Date() },
      pageId: page.id,
      version: page.version,
      revisionId: page.draftId,
      saveKey: randomUUID(),
      restoreKey: randomUUID(),
    };
    await writeArtifact(directory, "rollback-plan.json", plan);
  }
  await verifySource(source);
  const documentKey = `pages:${plan.pageId}`;
  const baselineDocument = snapshot.documents.find(({ key }) => key === documentKey);
  const revision = snapshot.revisions.find(
    ({ id, documentKey: owner }) => id === plan.revisionId && owner === documentKey,
  );
  if (
    !baselineDocument ||
    baselineDocument.version !== plan.version ||
    baselineDocument.draftId !== plan.revisionId ||
    !revision
  )
    throw new RehearsalError("Rollback plan does not match the immutable history snapshot.");
  const altered = structuredClone(revision.body);
  const label = Object.values(altered.texts as Record<string, { en: string }>).find(
    (text) => typeof text.en === "string" && text.en.length < 5950,
  );
  if (!label) throw new RehearsalError("The rollback fixture needs an editable bilingual field.");
  label.en += " [isolated rollback rehearsal]";
  const workflow = new EditorialWorkflow();
  await store.write((unit) =>
    workflow.apply(unit, plan.actor, "pages", plan.pageId, {
      action: "save",
      version: plan.version,
      key: plan.saveKey,
      body: altered,
    }),
  );
  const restored = await store.write((unit) =>
    workflow.apply(unit, plan.actor, "pages", plan.pageId, {
      action: "restore",
      version: plan.version + 1,
      key: plan.restoreKey,
      revisionId: revision.id,
    }),
  );
  assert.equal(historyHash(restored.draft.body), historyHash(revision.body));
  assert.equal(restored.reviewId, null);
  assert.equal(restored.publishedId, baselineDocument.publishedId);
  await assert.rejects(
    store.write((unit) =>
      workflow.apply(unit, plan.actor, "pages", plan.pageId, {
        action: "publish",
        version: plan.version + 2,
        key: randomUUID(),
      }),
    ),
    (error: unknown) =>
      !!error &&
      typeof error === "object" &&
      "getResponse" in error &&
      typeof error.getResponse === "function" &&
      error.getResponse()?.code === "CONTENT_REVIEW",
  );
  const current = await connection.run((db, client, signal) => scope.read(db, client, signal));
  const journal = captureHistoryChanges(source, current);
  const versions = journal.filter(({ kind }) => kind === "revisions");
  const receipts = journal.filter(({ kind }) => kind === "events");
  assert.deepEqual(
    versions.map(({ after }) => after?.number).sort(),
    [plan.version + 1, plan.version + 2].sort(),
  );
  assert.deepEqual(
    receipts.map(({ after }) => after?.requestKey).sort(),
    [plan.saveKey, plan.restoreKey].sort(),
  );
  const newRevisionIds = new Set(versions.map(({ key }) => key));
  const documents = journal.filter(({ kind }) => kind === "documents");
  assert.equal(documents.length, 1);
  assert.equal(documents[0]?.key, documentKey);
  assert.ok(
    journal.every(
      ({ kind, before, after }) =>
        kind === "documents" ||
        (before === null &&
          after !== null &&
          ((kind === "revisions" &&
            after.documentKey === documentKey &&
            after.actorId === plan.actor.id) ||
            (kind === "events" &&
              after.target === documentKey &&
              after.actorId === plan.actor.id &&
              newRevisionIds.has(after.revisionId)) ||
            (kind === "usage" &&
              after.documentKey === documentKey &&
              newRevisionIds.has(after.revisionId)))),
    ),
  );
  await report(directory, "rollback-journal", { journal, fixtureActor: plan.actor.id });

  const replay = reconcileHistoryChanges(source, journal);
  assert.equal(replay.applied, journal.length);
  assert.deepEqual(historyManifest(replay.rows), historyManifest(current));
  assert.deepEqual(relationshipIssues(replay.rows), []);
  const second = reconcileHistoryChanges(replay.rows, journal);
  assert.equal(second.applied, 0);
  assert.equal(second.alreadyApplied, journal.length);
  const divergent = {
    ...source,
    documents: source.documents.map((doc) =>
      doc.key === `pages:${plan.pageId}` ? { ...doc, version: doc.version + 10 } : doc,
    ),
  };
  const conflict = reconcileHistoryChanges(divergent, journal);
  assert.equal(conflict.applied, 0);
  assert.equal(conflict.conflicts.length, 1);
  assert.deepEqual(historyManifest(conflict.rows), historyManifest(divergent));
  await report(directory, "rollback-shadow", replay.rows);
  const publicView = await comparePublic(snapshot, store);
  assert.equal(publicView.mismatches.length, 0);
  await verifySource(source);
  return {
    preWriteSourceUnchanged: true,
    postWriteSourceUnchanged: true,
    replayedIntoOfflineShadow: replay.applied,
    repeatedReplay: second.alreadyApplied,
    conflictRejected: conflict.conflicts.length,
    publicView,
    sourceHistoryRetained: true,
    draftRequiresReview: true,
    reverseMySqlWrites: 0,
  };
}

async function main([command, runId, ...args]: string[]) {
  if (
    !command ||
    !commands.includes(command) ||
    !runId ||
    !/^[a-f0-9]{32}$/.test(runId) ||
    args.length
  )
    throw new RehearsalError(
      "Use export, plan, apply-one, apply, verify, rollback-test or cleanup with a 32-digit hex run ID.",
    );
  const directory = join(localRoot, runId);
  if (command === "export") {
    await mkdir(directory, { recursive: true });
    const snapshot = await captureEditorialHistory();
    const rows = historyRows(snapshot);
    const issues = relationshipIssues(rows);
    await writeArtifact(directory, "snapshot.ejson", snapshot);
    const audit = { ...summarize(snapshot, rows), issues };
    await report(directory, "source-audit", audit);
    console.log(JSON.stringify(audit));
    if (issues.length)
      throw new RehearsalError("Source relationships need review before migration.");
    return;
  }
  const snapshot = await readArtifact<HistorySnapshot>(directory, "snapshot.ejson");
  if (snapshot.version !== 1) throw new RehearsalError("Unsupported history snapshot version.");
  const source = historyRows(snapshot);
  const issues = relationshipIssues(source);
  if (issues.length && command !== "cleanup")
    throw new RehearsalError("Snapshot relationship validation failed. Review the source audit.");
  const scope = new HistoryScope(runId, historyHash(snapshot));
  const connection = new MongoConnection(testMongoSettings(loadMongoEnvironment()));
  const store = new MongoEditorialStore(connection, runId, { useInquiryReferences: true });
  try {
    await connection.ping();
    let result: object;
    switch (command) {
      case "plan": {
        const base = await connection.run((db, client, signal) => scope.read(db, client, signal));
        const diff = historyDiff(source, base);
        result = {
          scopes: scope.plan.map(({ name }) => name),
          matched: diff.matched,
          missing: Object.fromEntries(
            historyKinds.map((kind) => [kind, diff.missing[kind].length]),
          ),
          conflicts: diff.conflicts,
        };
        if (diff.conflicts.length) process.exitCode = 1;
        break;
      }
      case "apply-one":
      case "apply":
        result = await apply(directory, source, connection, scope, command === "apply-one");
        break;
      case "verify":
        result = await verify(directory, snapshot, source, connection, scope, store);
        break;
      case "rollback-test":
        result = await rollback(directory, snapshot, source, connection, scope, store);
        break;
      case "cleanup": {
        const deleted = await connection.run((db, _client, signal) => scope.cleanup(db, signal));
        const protectedCounts = await mongoProof(directory, connection);
        result = {
          droppedOwnedCollections: Object.keys(deleted).length,
          deletedOwnedRows: Object.values(deleted).reduce((a, b) => a + b, 0),
          protectedCounts,
        };
        break;
      }
      default:
        throw new RehearsalError("Invalid history command.");
    }
    await report(directory, command, result);
    console.log(JSON.stringify(result));
  } finally {
    await connection.onApplicationShutdown();
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  const name = error instanceof Error ? error.name : "unknown";
  process.stderr.write(
    (error instanceof RehearsalError
      ? error.message
      : `History rehearsal failed (${name}). See local reports and verify access.`) + "\n",
  );
  process.exitCode = 1;
});
