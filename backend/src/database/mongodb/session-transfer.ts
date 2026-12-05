import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { BSON, MongoClient } from "mongodb";
import { authSessionSchema } from "../../auth/mongo-identity.schemas.js";
import type { TableSnapshot } from "./full-source-snapshot.js";
import { verifyFullSource } from "./full-source-verify.js";
import { operationalDefinition } from "./operational-schema.js";
import { loadMongoEnvironment, testMongoSettings } from "./settings.js";

type Source = { version: number; tables: Record<string, TableSnapshot> };
type Session = {
  tokenHash: string; userId: null; securityVersion: number; expiresAt: Date;
  assurance: "anonymous"; authenticatedAt: null; mfaAt: null; attempts: 0;
};

export function mapLegacyAnonymousSessions(table: TableSnapshot): Session[] {
  const columns = table.columns.map((column) => column.name).sort();
  if (JSON.stringify(columns) !== JSON.stringify(["expiresAt", "securityVersion", "tokenHash", "userId"]))
    throw new Error("Source session columns differ from the reviewed five-migration schema");
  return table.rows.map((row) => {
    if (
      typeof row.tokenHash !== "string" || !/^[a-f0-9]{64}$/.test(row.tokenHash) ||
      row.userId !== null || row.securityVersion !== 0 ||
      !(row.expiresAt instanceof Date) || !Number.isFinite(row.expiresAt.getTime())
    ) throw new Error("Legacy session requires an explicit conversion decision");
    return {
      tokenHash: row.tokenHash, userId: null, securityVersion: 0,
      expiresAt: row.expiresAt, assurance: "anonymous", authenticatedAt: null,
      mfaAt: null, attempts: 0,
    };
  });
}

const digest = (row: Session) => createHash("sha256")
  .update(BSON.EJSON.stringify(row, { relaxed: false })).digest("hex");

/** Only the six legacy anonymous sessions are mapped; all other operational tables need their own reviewed mapper. */
export async function transferAnonymousSessions(command: string, file: string) {
  if (!["dry-run", "apply-test", "verify"].includes(command)) throw new Error("Invalid transfer command");
  const root = resolve(".tmp/mysql-full-snapshot") + sep;
  const absolute = resolve(file);
  const id = basename(absolute)
    .match(/^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.ejson$/)
    ?.[1]?.replaceAll("-", "");
  if (!absolute.startsWith(root) || !id) throw new Error("Source snapshot path is outside the ignored workspace");
  const source = BSON.EJSON.parse(await readFile(absolute, "utf8")) as Source;
  const proof = verifyFullSource(source);
  const table = source.tables.auth_sessions;
  if (!table) throw new Error("Source sessions are absent");
  const rows = mapLegacyAnonymousSessions(table);
  const name = `auth_sessions_transfer_${id}`;
  const settings = testMongoSettings(loadMongoEnvironment());
  const client = new MongoClient(settings.uri, {
    serverSelectionTimeoutMS: settings.timeoutMs,
    connectTimeoutMS: settings.timeoutMs,
    socketTimeoutMS: settings.timeoutMs,
  });
  try {
    await client.connect();
    const db = client.db(settings.database);
    const definition = operationalDefinition(name, authSessionSchema);
    const existing = await db.listCollections({ name }).next();
    if (existing && JSON.stringify((existing as { options?: { validator?: unknown } }).options?.validator) !== JSON.stringify(definition.validator))
      throw new Error("Owned session collection validator differs");
    if (existing) {
      const actualIndexes = await db.collection(name).listIndexes().toArray();
      for (const expected of definition.indexes) {
        const actual = actualIndexes.find((index) => index.name === expected.options.name);
        if (
          !actual || JSON.stringify(actual.key) !== JSON.stringify(expected.keys) ||
          !!actual.unique !== !!expected.options.unique
        ) throw new Error("Owned session collection index differs");
      }
    }
    const current = existing
      ? await db.collection<Session>(name).find({}, { projection: { _id: 0 } }).toArray()
      : [];
    const byToken = new Map(rows.map((row) => [row.tokenHash, row]));
    const seen = new Set<string>();
    let matched = 0;
    for (const row of current) {
      if (seen.has(row.tokenHash)) throw new Error("Duplicate destination session");
      seen.add(row.tokenHash);
      const expected = byToken.get(row.tokenHash);
      if (!expected || digest(row) !== digest(expected)) throw new Error("Destination session conflict");
      matched++;
    }
    const missing = rows.filter((row) => !seen.has(row.tokenHash));
    if (command === "verify" && missing.length) throw new Error("Destination session transfer incomplete");
    if (command === "apply-test") {
      if (!existing) {
        await db.createCollection(name, {
          validator: definition.validator, validationLevel: "strict", validationAction: "error",
        });
        for (const index of definition.indexes)
          await db.collection(name).createIndex(index.keys, index.options);
      }
      if (missing.length) await db.collection<Session>(name).insertMany(missing);
    }
    return {
      database: settings.database, collection: name, sourceFingerprint: proof.fingerprint,
      sourceCount: rows.length, matched, inserted: command === "apply-test" ? missing.length : 0,
      pending: command === "apply-test" ? 0 : missing.length,
    };
  } finally {
    await client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  transferAnonymousSessions(process.argv[2] ?? "", process.argv[3] ?? "")
    .then((result) => process.stdout.write(JSON.stringify(result) + "\n"))
    .catch(() => {
      process.stderr.write("Anonymous session transfer failed; no hashes or credentials logged.\n");
      process.exitCode = 1;
    });
