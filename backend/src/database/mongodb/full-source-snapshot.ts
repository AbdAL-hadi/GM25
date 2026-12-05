import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import mysql from "mysql2/promise";
import { BSON } from "mongodb";
import { loadEnvironment } from "../../config/environment.js";

type Column = { name: string; dataType: string };
export type TableSnapshot = {
  columns: Column[];
  keys: string[];
  rows: Record<string, unknown>[];
  count: number;
  sha256: string;
};
const identifier = (value: string) => {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(value)) throw new Error("Unsafe source identifier");
  return `\`${value}\``;
};

/** A full, read-only source capture. Raw rows stay in an ignored local file, never stdout. */
export async function captureFullSource() {
  const env = loadEnvironment();
  const connection = await mysql.createConnection({
    host: env.dbHost,
    port: env.dbPort,
    user: env.dbUsername,
    password: env.dbPassword,
    database: env.dbDatabase,
    connectTimeout: env.dbTimeoutMs,
    timezone: "Z",
    decimalNumbers: false,
    multipleStatements: false,
  });
  try {
    await connection.query("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await connection.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
    const [tableRows] = await connection.query<mysql.RowDataPacket[]>("SHOW TABLES");
    const names = tableRows.map((row) => String(Object.values(row)[0])).sort();
    const tables: Record<string, TableSnapshot> = {};
    for (const name of names) {
      identifier(name);
      const [columnRows] = await connection.execute<mysql.RowDataPacket[]>(
        `SELECT COLUMN_NAME name, DATA_TYPE dataType FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY ORDINAL_POSITION`,
        [name],
      );
      const columns = columnRows.map((row) => ({
        name: String(row.name),
        dataType: String(row.dataType),
      }));
      const [keyRows] = await connection.execute<mysql.RowDataPacket[]>(
        `SELECT COLUMN_NAME name FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
         WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_NAME='PRIMARY'
         ORDER BY ORDINAL_POSITION`,
        [name],
      );
      if (!columns.length || !keyRows.length) throw new Error("Source table has no stable key");
      const keys = keyRows.map((row) => String(row.name));
      const order = keys.map(identifier).join(", ");
      const [rows] = await connection.query<mysql.RowDataPacket[]>(
        `SELECT * FROM ${identifier(name)} ORDER BY ${order}`,
      );
      const safeRows = rows.map((row) => ({ ...row }));
      const encoded = BSON.EJSON.stringify(safeRows, { relaxed: false });
      tables[name] = {
        columns,
        keys,
        rows: safeRows,
        count: safeRows.length,
        sha256: createHash("sha256").update(encoded).digest("hex"),
      };
    }
    await connection.query("ROLLBACK");
    const snapshot = {
      version: 1,
      capturedAt: new Date(),
      sourceDatabase: env.dbDatabase,
      tables,
    };
    const directory = ".tmp/mysql-full-snapshot";
    await mkdir(directory, { recursive: true });
    const file = join(directory, `${randomUUID()}.ejson`);
    await writeFile(file, BSON.EJSON.stringify(snapshot, null, 2, { relaxed: false }) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    return {
      file,
      tableCount: names.length,
      fingerprint: createHash("sha256")
        .update(names.map((name) => `${name}:${tables[name]!.sha256}`).join("\n"))
        .digest("hex"),
      counts: Object.fromEntries(names.map((name) => [name, tables[name]!.count])),
    };
  } finally {
    await connection.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  captureFullSource()
    .then((result) => process.stdout.write(JSON.stringify(result) + "\n"))
    .catch(() => {
      process.stderr.write("Read-only source snapshot failed; no credentials or rows logged.\n");
      process.exitCode = 1;
    });
