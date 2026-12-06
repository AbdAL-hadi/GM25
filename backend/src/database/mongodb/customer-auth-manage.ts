import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BSON, type Db, type MongoClient } from "mongodb";
import { ConfigurationError } from "../../config/environment.js";
import { MongoConnection } from "./connection.js";
import { customerAuthCollectionNames, customerAuthDefinitions,
  customerAuthSchemaState, applyCustomerAuthTestSchema,
  requireCustomerAuthSchema } from "./customer-auth-schema.js";
import { verifyPreviewRole } from "./preview-role.js";
import { atlasMongoSettings, loadMongoEnvironment, testMongoSettings } from "./settings.js";

const backupRoot = resolve(".tmp/customer-auth-backup");
function backupPaths(runId: string | undefined) {
  if (!runId || !/^[a-f0-9]{32}$/.test(runId))
    throw new ConfigurationError("Customer backup requires a 32-character lowercase hex run ID");
  const directory = join(backupRoot, runId);
  return { directory, file: join(directory, "gm25-before.ejson"),
    checksum: join(directory, "gm25-before.sha256") };
}

type CapturedCollection = {
  name: string; metadata: unknown; indexes: unknown[]; documents: unknown[];
};
export type CustomerBackup = {
  version: 1; database: "GM25"; capturedAt: Date;
  collections: CapturedCollection[];
};

async function capture(db: Db, client: MongoClient): Promise<CustomerBackup> {
  const metadata = await db.listCollections({}, { nameOnly: false }).toArray();
  const collections = await client.withSession({ snapshot: true }, async (session) => {
    const result: CapturedCollection[] = [];
    for (const item of metadata.sort((a, b) => a.name.localeCompare(b.name))) {
      if (item.type !== "collection")
        throw new ConfigurationError("GM25 contains a non-collection namespace");
      result.push({ name: item.name, metadata: item,
        indexes: await db.collection(item.name).listIndexes().toArray(),
        documents: await db.collection(item.name).find({}, { session })
          .sort({ _id: 1 }).toArray() });
    }
    return result;
  });
  return { version: 1, database: "GM25", capturedAt: new Date(), collections };
}

function digest(value: unknown): string {
  return createHash("sha256").update(BSON.EJSON.stringify(value, null, 0, { relaxed: false }))
    .digest("hex");
}

async function saveBackup(db: Db, client: MongoClient, runId: string) {
  const paths = backupPaths(runId);
  const state = await capture(db, client);
  const serialized = BSON.EJSON.stringify(state, null, 2, { relaxed: false }) + "\n";
  await mkdir(backupRoot, { recursive: true });
  await mkdir(paths.directory, { recursive: false });
  await writeFile(paths.file, serialized, { flag: "wx", mode: 0o600 });
  const checksum = createHash("sha256").update(serialized).digest("hex");
  await writeFile(paths.checksum, checksum + "\n", { flag: "wx", mode: 0o600 });
  return { backup: paths.file, checksum: "verified",
    collections: state.collections.length,
    documents: state.collections.reduce((count, item) => count + item.documents.length, 0) };
}

async function loadBackup(runId: string): Promise<CustomerBackup> {
  const paths = backupPaths(runId);
  const serialized = await readFile(paths.file, "utf8");
  const checksum = (await readFile(paths.checksum, "utf8")).trim();
  if (createHash("sha256").update(serialized).digest("hex") !== checksum)
    throw new ConfigurationError("Customer backup checksum differs");
  const parsed = BSON.EJSON.parse(serialized) as CustomerBackup;
  if (parsed.version !== 1 || parsed.database !== "GM25" ||
    !Array.isArray(parsed.collections))
    throw new ConfigurationError("Customer backup format differs");
  return parsed;
}

export function assertUnchanged(before: CustomerBackup, current: CustomerBackup) {
  const authNames = new Set(customerAuthCollectionNames);
  const original = before.collections.filter((item) => !authNames.has(item.name));
  const latest = current.collections.filter((item) => !authNames.has(item.name));
  if (digest(original) !== digest(latest))
    throw new ConfigurationError("Existing GM25 collections changed since customer backup");
  for (const item of current.collections.filter((entry) => authNames.has(entry.name))) {
    if (item.documents.length)
      throw new ConfigurationError("Existing customer collection contains records");
  }
}

async function applyProductionSchema(db: Db, client: MongoClient, runId: string) {
  const backup = await loadBackup(runId);
  assertUnchanged(backup, await capture(db, client));
  const before = await customerAuthSchemaState(db);
  for (const definition of customerAuthDefinitions) {
    if (before.missingCollections.includes(definition.name))
      await db.createCollection(definition.name, {
        validator: definition.validator, validationLevel: "strict", validationAction: "error",
      });
    for (const index of definition.indexes)
      await db.collection(definition.name).createIndex(index.keys, index.options);
  }
  await requireCustomerAuthSchema(db);
  assertUnchanged(backup, await capture(db, client));
  return { database: db.databaseName,
    collectionsCreated: before.missingCollections.length,
    indexesCreated: before.missingIndexes.length,
    existingCollectionsUnchanged: true };
}

async function main(command: string | undefined, runId?: string) {
  if (!["plan-prod", "plan-test", "apply-test", "backup-prod", "apply-prod"].includes(command ?? ""))
    throw new ConfigurationError("Use plan-prod, plan-test, apply-test, backup-prod or apply-prod");
  const production = command?.endsWith("-prod") ?? false;
  const input = loadMongoEnvironment();
  const connection = new MongoConnection(production
    ? atlasMongoSettings(input) : testMongoSettings(input));
  try {
    if (production) await verifyPreviewRole(connection, command === "apply-prod");
    const report = await connection.run(async (db, client) => {
      if (db.databaseName !== (production ? "GM25" : "GM25_test"))
        throw new ConfigurationError("Unexpected customer schema database");
      if (command === "backup-prod") return saveBackup(db, client, runId!);
      if (command === "apply-prod") return applyProductionSchema(db, client, runId!);
      const before = await customerAuthSchemaState(db);
      if (command !== "apply-test") return { database: db.databaseName, ...before };
      return { database: db.databaseName,
        ...(await applyCustomerAuthTestSchema(db)),
        ...(await customerAuthSchemaState(db)) };
    });
    process.stdout.write(JSON.stringify(report) + "\n");
  } finally {
    await connection.onApplicationShutdown();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main(process.argv[2], process.argv[3]).catch((error: unknown) => {
    process.stderr.write(error instanceof ConfigurationError ? `${error.message}\n`
      : "Customer schema inspection failed; no credentials or records logged.\n");
    process.exitCode = 1;
  });
