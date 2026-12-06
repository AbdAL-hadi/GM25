import "reflect-metadata";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { BSON, type Db, type Document, type IndexDescription, type MongoClient } from "mongodb";
import { catalogCollections, catalogSchema } from "../../catalog/mongo-catalog.schema.js";
import { MongoCatalogReader } from "../../catalog/mongo-catalog.reader.js";
import { compareCatalogReaders } from "../../catalog/catalog-parity.js";
import { editorialCollections, editorialPlan } from "../../content/mongo-editorial.schema.js";
import { MongoEditorialStore } from "../../content/mongo-editorial.store.js";
import { publicOutcome, captureEditorialHistory } from "../../content/history-source.js";
import {
  historyHash, historyKey, historyRows, relationshipIssues,
  type HistoryKind, type HistoryRows, type HistorySnapshot,
} from "../../content/history-data.js";
import { MongoConnection } from "./connection.js";
import { verifyPreviewRole } from "./preview-role.js";
import { publicImportStateCollection, publicImportStateValidator } from "./public-import-state.js";
import { atlasMongoSettings, loadMongoEnvironment } from "./settings.js";

const kinds = ["products", "terms", "packages", "documents", "revisions", "media", "usage"] as const;
type Kind = (typeof kinds)[number];
type Rows = Record<Kind, Document[]>;
const names: Record<Kind, string> = { ...catalogCollections,
  documents: editorialCollections.documents, revisions: editorialCollections.revisions,
  media: editorialCollections.media, usage: editorialCollections.usage };
const definitions = [
  ...catalogSchema,
  ...editorialPlan(),
  { name: publicImportStateCollection, validator: publicImportStateValidator, indexes: [] },
] as { name: string; validator: Document; indexes: IndexDescription[] }[];
const localRoot = ".tmp/mongodb-history";
const dataRoot = resolve("../frontend/dist") + sep;

export class PublicMigrationError extends Error {}
const fail = (message: string): never => { throw new PublicMigrationError(message); };

function publicRows(snapshot: HistorySnapshot): Rows {
  const all = historyRows(snapshot);
  return Object.fromEntries(kinds.map((kind) => [kind, all[kind]])) as Rows;
}

function sourceHash(rows: Rows) {
  return historyHash(Object.fromEntries(kinds.map((kind) => [kind,
    rows[kind].map((row) => [historyKey(kind, row), row])
      .sort(([a], [b]) => String(a).localeCompare(String(b)))])));
}

function snapshotPath(runId: string) {
  if (!/^[a-f0-9]{32}$/.test(runId)) fail("A 32-character history run ID is required");
  return join(localRoot, runId);
}

async function loadSnapshot(directory: string) {
  const snapshot = BSON.EJSON.parse(await readFile(join(directory, "snapshot.ejson"), "utf8")) as HistorySnapshot;
  if (snapshot.version !== 1) fail("Unsupported history snapshot version");
  const all = historyRows(snapshot);
  const issues = relationshipIssues(all);
  if (issues.length) fail(`Source has ${issues.length} broken relationships`);
  if (snapshot.events.length || snapshot.inquiries.length || snapshot.lines.length ||
    snapshot.inquiryHistory.length || Object.values(snapshot.omittedInquiryRows).some(Boolean))
    fail("Private or editorial-event records require a separate migration");
  if (snapshot.media.some((row) => row.source !== "original") ||
    snapshot.files.length !== snapshot.media.length ||
    snapshot.files.some((file) => file.state !== "readable"))
    fail("Public media bytes are unavailable or include uploads");
  const rows = publicRows(snapshot);
  return { snapshot, rows, hash: sourceHash(rows) };
}

function describeIndex(index: IndexDescription) {
  return { name: String(index.name), key: index.key,
    unique: !!index.unique, partialFilterExpression: index.partialFilterExpression ?? null };
}

async function schemaState(db: Db, signal: AbortSignal) {
  if (db.databaseName !== "GM25") fail("Public import requires GM25");
  const metadata = await db.listCollections({}, { nameOnly: false, signal }).toArray();
  const byName = new Map(metadata.map((item) => [item.name, item]));
  const missingCollections: string[] = [];
  const missingIndexes: string[] = [];
  for (const spec of definitions) {
    const existing = byName.get(spec.name);
    if (!existing) {
      missingCollections.push(spec.name);
      missingIndexes.push(...spec.indexes.map((index) => `${spec.name}.${index.name}`));
      continue;
    }
    if (existing.type !== "collection" ||
      !isDeepStrictEqual(existing.options?.validator, spec.validator) ||
      (existing.options?.validationLevel ?? "strict") !== "strict" ||
      (existing.options?.validationAction ?? "error") !== "error")
      fail(`Existing validator differs for ${spec.name}`);
    const indexes = await db.collection(spec.name).listIndexes().toArray();
    for (const expected of spec.indexes) {
      const current = indexes.find((index) => index.name === expected.name);
      if (!current) missingIndexes.push(`${spec.name}.${expected.name}`);
      else if (!isDeepStrictEqual(describeIndex(current), describeIndex(expected)))
        fail(`Existing index differs for ${spec.name}.${expected.name}`);
    }
  }
  return { metadata, missingCollections, missingIndexes };
}

async function readTarget(db: Db, client: MongoClient, signal: AbortSignal,
  present: Set<string>): Promise<Rows> {
  return client.withSession({ snapshot: true }, async (session) => {
    const rows = {} as Rows;
    for (const kind of kinds) {
      const name = names[kind];
      rows[kind] = present.has(name)
        ? await db.collection(name).find({}, { session, signal,
          projection: { _id: 0 } }).toArray() : [];
    }
    return rows;
  });
}

function diff(source: Rows, target: Rows) {
  const missing = {} as Rows;
  const matched = {} as Record<Kind, number>;
  const targetOnly = {} as Record<Kind, number>;
  const conflicts: { kind: Kind; key: string }[] = [];
  for (const kind of kinds) {
    const wanted = new Map(source[kind].map((row) => [historyKey(kind, row), row]));
    const existing = new Map(target[kind].map((row) => [historyKey(kind, row), row]));
    missing[kind] = [];
    matched[kind] = 0;
    for (const [key, row] of wanted) {
      const current = existing.get(key);
      if (!current) missing[kind].push(row);
      else if (historyHash(row) === historyHash(current)) matched[kind]++;
      else conflicts.push({ kind, key });
    }
    targetOnly[kind] = [...existing.keys()].filter((key) => !wanted.has(key)).length;
    if (existing.size !== target[kind].length) fail(`Duplicate target identities in ${kind}`);
  }
  return { missing, matched, targetOnly, conflicts };
}

async function inspect(connection: MongoConnection, rows: Rows) {
  return connection.run(async (db, client, signal) => {
    const schema = await schemaState(db, signal);
    const present = new Set(schema.metadata.map((item) => item.name));
    const target = await readTarget(db, client, signal, present);
    const comparison = diff(rows, target);
    const marker = present.has(publicImportStateCollection)
      ? await db.collection<{ _id: string; sourceHash: string; recordCount: number }>(
        publicImportStateCollection).findOne({ _id: "current" }, { signal })
      : null;
    return { schema, target, comparison, marker };
  });
}

function summary(rows: Rows, state: Awaited<ReturnType<typeof inspect>>) {
  return {
    source: Object.fromEntries(kinds.map((kind) => [kind, rows[kind].length])),
    target: Object.fromEntries(kinds.map((kind) => [kind, state.target[kind].length])),
    matched: state.comparison.matched,
    missing: Object.fromEntries(kinds.map((kind) => [kind, state.comparison.missing[kind].length])),
    targetOnly: state.comparison.targetOnly,
    conflicts: state.comparison.conflicts,
    missingCollections: state.schema.missingCollections,
    missingIndexes: state.schema.missingIndexes,
    marker: state.marker ? "present" : "absent",
  };
}

async function backup(directory: string, connection: MongoConnection, hash: string) {
  const file = join(directory, "gm25-before.ejson");
  if (existsSync(file)) fail("Destination backup already exists for this run");
  const data = await connection.run(async (db, client, signal) => {
    const metadata = await db.listCollections({}, { nameOnly: false, signal }).toArray();
    const namesPresent = new Set(metadata.map((item) => item.name));
    const collections = await client.withSession({ snapshot: true }, async (session) => {
      const result = [];
      for (const spec of definitions) {
        if (!namesPresent.has(spec.name)) continue;
        result.push({ name: spec.name,
          metadata: metadata.find((item) => item.name === spec.name),
          indexes: await db.collection(spec.name).listIndexes().toArray(),
          documents: await db.collection(spec.name).find({}, { session, signal }).toArray(),
        });
      }
      return result;
    });
    return { version: 1, database: db.databaseName, sourceHash: hash,
      capturedAt: new Date(), collectionCount: metadata.length,
      otherCollectionNames: metadata.map((item) => item.name)
        .filter((name) => !definitions.some((spec) => spec.name === name)), collections };
  });
  const serialized = BSON.EJSON.stringify(data, null, 2, { relaxed: false }) + "\n";
  await writeFile(file, serialized, { flag: "wx", mode: 0o600 });
  await writeFile(`${file}.sha256`, createHash("sha256").update(serialized).digest("hex") + "\n",
    { flag: "wx", mode: 0o600 });
  return { backup: file, existingCollections: data.collectionCount,
    publicDocuments: data.collections.reduce((count, item) => count + item.documents.length, 0) };
}

async function requireBackup(directory: string, hash: string) {
  const file = join(directory, "gm25-before.ejson");
  const serialized = await readFile(file, "utf8");
  const digest = (await readFile(`${file}.sha256`, "utf8")).trim();
  if (createHash("sha256").update(serialized).digest("hex") !== digest)
    fail("Destination backup checksum differs");
  const saved = BSON.EJSON.parse(serialized);
  if (saved.version !== 1 || saved.database !== "GM25" || saved.sourceHash !== hash)
    fail("Destination backup does not match this source snapshot");
}

async function requireCurrentSource(snapshot: HistorySnapshot, hash: string) {
  const current = await captureEditorialHistory();
  if (sourceHash(publicRows(current)) !== hash ||
    historyHash(current.files) !== historyHash(snapshot.files))
    fail("MySQL public source or media files changed since the saved snapshot");
}

async function applySchema(connection: MongoConnection) {
  return connection.run(async (db, _client, signal, maxTimeMS) => {
    const before = await schemaState(db, signal);
    const missing = new Set(before.missingCollections);
    for (const spec of definitions) {
      signal.throwIfAborted();
      if (missing.has(spec.name))
        await db.createCollection(spec.name, { validator: spec.validator,
          validationAction: "error", validationLevel: "strict", maxTimeMS });
      if (spec.indexes.length)
        await db.collection(spec.name).createIndexes(spec.indexes, { maxTimeMS });
    }
    const after = await schemaState(db, signal);
    if (after.missingCollections.length || after.missingIndexes.length)
      fail("Public schema or indexes remain incomplete");
    return { collectionsCreated: before.missingCollections.length,
      indexesCreated: before.missingIndexes.length };
  });
}

async function applyRows(connection: MongoConnection, missing: Rows) {
  const inserted = Object.fromEntries(kinds.map((kind) => [kind, 0])) as Record<Kind, number>;
  const order: Kind[] = ["terms", "products", "packages", "media", "revisions", "documents", "usage"];
  for (const kind of order) {
    for (let offset = 0; offset < missing[kind].length; offset += 20) {
      const batch = missing[kind].slice(offset, offset + 20);
      const count = await connection.run((db, client, _signal, maxTimeMS) =>
        client.withSession((session) => session.withTransaction(async () => {
          const result = await db.collection(names[kind]).insertMany(batch,
            { session, forceServerObjectId: true });
          return result.insertedCount;
        }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" },
          maxCommitTimeMS: maxTimeMS })));
      inserted[kind] += count ?? 0;
    }
  }
  return inserted;
}

async function verifyAssets(snapshot: HistorySnapshot) {
  const media = new Map(snapshot.media.map((item) => [item.id, item]));
  let verified = 0;
  for (const entry of snapshot.files) {
    const record = media.get(entry.mediaId);
    if (!record) throw new PublicMigrationError("An original media record is missing");
    if (record.source !== "original" ||
      !/^\/assets\/[A-Za-z0-9/_.-]+$/.test(record.url) || record.url.includes(".."))
      fail("An original media path cannot be verified");
    const file = resolve("../frontend/dist", record.url.slice(1));
    if (!file.startsWith(dataRoot)) fail("A media path escapes frontend/dist");
    const bytes = await readFile(file);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (bytes.length !== entry.bytes || sha256 !== entry.sha256)
      fail(`Built media bytes differ for ${entry.mediaId}`);
    verified++;
  }
  return verified;
}

async function verifyData(connection: MongoConnection, snapshot: HistorySnapshot, rows: Rows) {
  const state = await inspect(connection, rows);
  if (state.schema.missingCollections.length || state.schema.missingIndexes.length ||
    state.comparison.conflicts.length ||
    kinds.some((kind) => state.comparison.missing[kind].length || state.comparison.targetOnly[kind]))
    fail("Public record, schema or index parity is incomplete");
  const targetRelations = relationshipIssues({ ...historyRows(snapshot), ...state.target } as HistoryRows);
  if (targetRelations.length) fail(`Imported public data has ${targetRelations.length} broken relationships`);
  const assets = await verifyAssets(snapshot);
  const catalog = {} as Record<"development" | "production", { checks: number; differences: number }>;
  for (const mode of ["development", "production"] as const) {
    const reader = new MongoCatalogReader(connection, { nodeEnv: mode });
    const mongoView = await reader.read();
    const result = await compareCatalogReaders(snapshot.catalog.published[mode], mongoView);
    catalog[mode] = { checks: result.checks, differences: result.differences.length };
    if (result.differences.length) {
      const actual = new Map(mongoView.rows.map((row) => [row.id, row]));
      const fields = snapshot.catalog.published[mode].rows.flatMap((row) => {
        const found = actual.get(row.id);
        return Object.keys(row).filter((key) =>
          !isDeepStrictEqual(row[key as keyof typeof row], found?.[key as keyof typeof row]))
          .map((key) => `${row.id}.${key}`);
      });
      fail(`Catalog ${mode} differs in ${result.differences.length} checks: ${result.differences.slice(0, 8).join(", ")}; fields ${fields.slice(0, 12).join(", ")}`);
    }
  }
  const store = new MongoEditorialStore(connection);
  const mismatches: number[] = [];
  for (const [index, item] of snapshot.publicCases.entries()) {
    const result = await publicOutcome(() =>
      store.publicDocs(item.production, item.kind, item.query, item.id));
    if (historyHash(result) !== historyHash(item.result)) mismatches.push(index + 1);
  }
  if (mismatches.length) fail(`Editorial public parity failed in ${mismatches.length} cases`);
  return { records: Object.fromEntries(kinds.map((kind) => [kind, state.comparison.matched[kind]])),
    relationships: 0, assets, catalog,
    editorialCases: snapshot.publicCases.length, editorialMismatches: 0 };
}

async function writeReport(directory: string, command: string, report: unknown) {
  await writeFile(join(directory, `gm25-public-${command}-${randomUUID()}.json`),
    JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  process.stdout.write(JSON.stringify(report) + "\n");
}

async function main(command: string | undefined, runId: string | undefined) {
  if (!command || !runId ||
    !["backup", "plan", "schema", "apply", "verify", "activate"].includes(command))
    throw new PublicMigrationError("Use backup, plan, schema, apply, verify or activate with a history run ID");
  const directory = snapshotPath(runId);
  await mkdir(directory, { recursive: true });
  const { snapshot, rows, hash } = await loadSnapshot(directory);
  const connection = new MongoConnection(atlasMongoSettings(loadMongoEnvironment()));
  try {
    await verifyPreviewRole(connection);
    if (command === "backup") {
      await writeReport(directory, command, await backup(directory, connection, hash));
      return;
    }
    const state = await inspect(connection, rows);
    const report = { database: "GM25", sourceHash: hash, ...summary(rows, state) };
    if (command === "plan") {
      await writeReport(directory, command, report);
      if (report.conflicts.length || Object.values(report.targetOnly).some(Boolean))
        process.exitCode = 1;
      return;
    }
    await requireBackup(directory, hash);
    if (state.marker && (state.marker.sourceHash !== hash ||
      state.marker.recordCount !== kinds.reduce((n, kind) => n + rows[kind].length, 0)))
      fail("Existing public import marker refers to another snapshot");
    if (report.conflicts.length || Object.values(report.targetOnly).some(Boolean))
      fail("Existing public records conflict with the verified source; see plan report");
    if (command === "schema" || command === "apply")
      await requireCurrentSource(snapshot, hash);
    if (command === "schema") {
      await writeReport(directory, command, { database: "GM25", ...await applySchema(connection) });
      return;
    }
    if (command === "apply") {
      if (report.missingCollections.length || report.missingIndexes.length)
        fail("Run the explicit schema command before importing");
      await writeReport(directory, command, { database: "GM25",
        inserted: await applyRows(connection, state.comparison.missing) });
      return;
    }
    const verified = await verifyData(connection, snapshot, rows);
    if (command === "verify") {
      await writeReport(directory, command, verified);
      return;
    }
    await requireCurrentSource(snapshot, hash);
    const marker = await connection.run(async (db, _client, signal) => {
      const collection = db.collection<{ _id: string; sourceHash: string;
        recordCount: number; completedAt: Date }>(publicImportStateCollection);
      const existing = await collection
        .findOne({ _id: "current" }, { signal });
      if (existing) return "unchanged";
      await collection.insertOne({
        _id: "current", sourceHash: hash,
        recordCount: kinds.reduce((count, kind) => count + rows[kind].length, 0),
        completedAt: new Date(),
      });
      return "created";
    });
    await writeReport(directory, command, { ...verified, marker });
  } finally {
    await connection.onApplicationShutdown();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main(process.argv[2], process.argv[3]).catch((error: unknown) => {
    process.stderr.write(error instanceof PublicMigrationError ? `${error.message}\n`
      : "GM25 public migration failed; check the ignored local report.\n");
    process.exitCode = 1;
  });
