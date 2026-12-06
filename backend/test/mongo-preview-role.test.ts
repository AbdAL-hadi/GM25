import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyPreviewRole } from "../src/database/mongodb/preview-role.js";
import type { MongoConnection } from "../src/database/mongodb/connection.js";

function connection(database: string, roles: unknown): MongoConnection {
  return {
    run: async (work: (db: any, client: any, signal: AbortSignal) => Promise<void>) =>
      work({ databaseName: database }, { db: () => ({ command: async () =>
        ({ authInfo: { authenticatedUserRoles: roles } }) }) }, AbortSignal.timeout(1000)),
  } as MongoConnection;
}

test("Render preview accepts only a single role scoped to GM25", async () => {
  await verifyPreviewRole(connection("GM25", [{ db: "GM25", role: "readWrite" }]));
  await verifyPreviewRole(connection("GM25", [{ db: "GM25", role: "read" }]));
  await verifyPreviewRole(connection("GM25", [{ db: "GM25", role: "readWrite" }]), true);
  await assert.rejects(verifyPreviewRole(connection("GM25",
    [{ db: "GM25", role: "read" }]), true), /readWrite credentials/);
  for (const roles of [[], [{ db: "admin", role: "root" }],
    [{ db: "GM25_test", role: "readWrite" }],
    [{ db: "GM25", role: "readWrite" }, { db: "GM25_test", role: "read" }]])
    await assert.rejects(verifyPreviewRole(connection("GM25", roles)), /scoped to GM25 only/);
  await assert.rejects(verifyPreviewRole(connection("GM25_test",
    [{ db: "GM25", role: "readWrite" }])), /scoped to GM25 only/);
});
