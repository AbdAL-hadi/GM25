import { test } from "node:test";
import assert from "node:assert/strict";
import { mapLegacyAnonymousSessions } from "../src/database/mongodb/session-transfer.js";
import type { TableSnapshot } from "../src/database/mongodb/full-source-snapshot.js";

const table = (row: Record<string, unknown>): TableSnapshot => ({
  columns: ["tokenHash", "userId", "securityVersion", "expiresAt"]
    .map((name) => ({ name, dataType: "fixture" })),
  keys: ["tokenHash"], rows: [row], count: 1, sha256: "fixture",
});

test("legacy anonymous sessions are mapped explicitly without losing token or expiry", () => {
  const expiresAt = new Date("2026-12-31T00:00:00.000Z");
  const tokenHash = "a".repeat(64);
  const result = mapLegacyAnonymousSessions(table({ tokenHash, userId: null, securityVersion: 0, expiresAt }));
  assert.deepEqual(result, [{
    tokenHash, userId: null, securityVersion: 0, expiresAt,
    assurance: "anonymous", authenticatedAt: null, mfaAt: null, attempts: 0,
  }]);
  assert.throws(() => mapLegacyAnonymousSessions(table({ tokenHash, userId: "user", securityVersion: 0, expiresAt })),
    /explicit conversion decision/);
  assert.throws(() => mapLegacyAnonymousSessions(table({ tokenHash, userId: null, securityVersion: 0, expiresAt: "bad" })),
    /explicit conversion decision/);
  assert.throws(() => mapLegacyAnonymousSessions({ ...table({ tokenHash, userId: null, securityVersion: 0, expiresAt }), columns: [] }),
    /columns differ/);
});
