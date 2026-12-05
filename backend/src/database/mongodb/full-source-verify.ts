import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { BSON } from "mongodb";
import type { TableSnapshot } from "./full-source-snapshot.js";

type Snapshot = { version: number; tables: Record<string, TableSnapshot> };
const fail = (kind: string): never => {
  throw new Error(`Source snapshot validation failed: ${kind}`);
};

/** Checks the saved bytes and cross-table references before any import is allowed. */
export function verifyFullSource(snapshot: Snapshot) {
  if (snapshot.version !== 1 || !snapshot.tables || typeof snapshot.tables !== "object")
    fail("format");
  const tables = snapshot.tables;
  const rows = (name: string) => tables[name]?.rows ?? [];
  for (const [name, table] of Object.entries(tables)) {
    if (!/^[a-z_]+$/.test(name) || !Array.isArray(table.rows) || !table.keys?.length)
      fail("table format");
    if (table.count !== table.rows.length) fail(`count in ${name}`);
    const digest = createHash("sha256")
      .update(BSON.EJSON.stringify(table.rows, { relaxed: false }))
      .digest("hex");
    if (digest !== table.sha256) fail(`digest in ${name}`);
    const seen = new Set<string>();
    for (const row of table.rows) {
      const key = JSON.stringify(table.keys.map((field) => row[field]));
      if (seen.has(key)) fail(`duplicate key in ${name}`);
      seen.add(key);
    }
  }
  const ids = (name: string, key = "id") => new Set(rows(name).map((row) => row[key]));
  const check = (name: string, field: string, target: string, targetKey = "id") => {
    const allowed = ids(target, targetKey);
    for (const row of rows(name))
      if (row[field] !== null && row[field] !== undefined && !allowed.has(row[field]))
        fail(`reference ${name}.${field}`);
  };
  check("catalog_translations", "productId", "catalog_products");
  check("catalog_packages", "productId", "catalog_products");
  check("content_revisions", "documentKey", "content_documents", "key");
  for (const field of ["draftId", "publishedId", "reviewId"])
    check("content_documents", field, "content_revisions");
  check("content_media_usage", "mediaId", "content_media");
  check("content_media_usage", "revisionId", "content_revisions");
  check("auth_sessions", "userId", "auth_users");
  check("auth_action_tokens", "userId", "auth_users");
  for (const name of [
    "customer_inquiry_lines", "customer_inquiry_history", "inquiry_actions",
    "inquiry_messages", "inquiry_internal_notes", "inquiry_audit_events",
    "inquiry_notifications",
  ]) check(name, "inquiryId", "customer_inquiries");
  return {
    tableCount: Object.keys(tables).length,
    rowCount: Object.values(tables).reduce((sum, table) => sum + table.count, 0),
    fingerprint: createHash("sha256")
      .update(Object.keys(tables).sort().map((name) => `${name}:${tables[name]!.sha256}`).join("\n"))
      .digest("hex"),
    digestsVerified: true,
    referencesVerified: true,
  };
}

async function main(file: string | undefined) {
  if (typeof file !== "string") throw new Error("Source snapshot validation failed: path");
  const selected: string = file;
  const root = resolve(".tmp/mysql-full-snapshot") + sep;
  if (!resolve(selected).startsWith(root) || !selected.endsWith(".ejson")) fail("path");
  const snapshot = BSON.EJSON.parse(await readFile(selected, "utf8")) as Snapshot;
  process.stdout.write(JSON.stringify(verifyFullSource(snapshot)) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main(process.argv[2]).catch(() => {
    process.stderr.write("Source snapshot verification failed; no rows or secrets logged.\n");
    process.exitCode = 1;
  });
