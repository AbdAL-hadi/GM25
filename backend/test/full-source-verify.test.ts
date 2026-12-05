import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { BSON } from "mongodb";
import { verifyFullSource } from "../src/database/mongodb/full-source-verify.js";

function table(rows: Record<string, unknown>[], keys: string[]) {
  return {
    columns: keys.map((name) => ({ name, dataType: "varchar" })),
    keys,
    rows,
    count: rows.length,
    sha256: createHash("sha256")
      .update(BSON.EJSON.stringify(rows, { relaxed: false }))
      .digest("hex"),
  };
}

test("source snapshot rejects altered bytes and broken editorial references", () => {
  const snapshot = {
    version: 1,
    tables: {
      content_documents: table(
        [{ key: "products:sample", draftId: "revision-1", publishedId: null, reviewId: null }],
        ["key"],
      ),
      content_revisions: table([{ id: "revision-1", documentKey: "products:sample" }], ["id"]),
    },
  };
  assert.equal(verifyFullSource(snapshot).referencesVerified, true);
  const broken = structuredClone(snapshot);
  broken.tables.content_documents.rows[0]!.draftId = "missing";
  broken.tables.content_documents = table(broken.tables.content_documents.rows, ["key"]);
  assert.throws(() => verifyFullSource(broken), /reference content_documents\.draftId/);
  const altered = structuredClone(snapshot);
  altered.tables.content_revisions.rows[0]!.documentKey = "unknown";
  assert.throws(() => verifyFullSource(altered), /digest in content_revisions/);
});
