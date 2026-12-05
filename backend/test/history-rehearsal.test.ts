import "reflect-metadata";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Db } from "mongodb";
import {
  historyHash,
  historyKinds,
  historyManifest,
  relationshipIssues,
  snapshotMediaPaths,
  type HistoryRows,
} from "../src/content/history-data.js";
import { captureHistoryChanges, reconcileHistoryChanges } from "../src/content/history-rollback.js";
import {
  HistoryScope,
  historyDiff,
  historyInquiryCollections,
} from "../src/content/history-scope.js";

const runId = "a".repeat(32);
const mediaUrl = "/api/v1/media/83fd1fb4-3dfc-4807-afb2-07ca536e663c.webp";
function rows(): HistoryRows {
  const sample = Object.fromEntries(
    historyKinds.map((kind) => [kind, []]),
  ) as unknown as HistoryRows;
  const date = new Date("2026-01-01T00:00:00.000Z");
  sample.documents = [
    {
      key: "pages:privacy",
      id: "privacy",
      kind: "pages",
      slug: "privacy",
      version: 1,
      draftId: "r1",
      publishedId: "r1",
      reviewId: null,
      updatedAt: date,
    },
  ];
  sample.revisions = [
    {
      id: "r1",
      documentKey: "pages:privacy",
      number: 1,
      createdAt: date,
      body: { id: "privacy", slug: "privacy", image: mediaUrl },
    },
  ];
  sample.media = [
    { id: "m1", url: mediaUrl, filename: mediaUrl.split("/").at(-1), createdAt: date },
  ];
  sample.usage = [{ documentKey: "pages:privacy", revisionId: "r1", mediaId: "m1" }];
  sample.products = [{ id: "p1" }];
  sample.packages = [{ id: "pkg", productId: "p1" }];
  sample.inquiries = [{ id: "i1" }];
  sample.lines = [
    {
      id: "line",
      inquiryId: "i1",
      productId: "p1",
      packageId: "pkg",
      position: 1,
      mediaUrls: [mediaUrl],
    },
  ];
  sample.inquiryHistory = [{ id: "ih1", inquiryId: "i1", occurredAt: date }];
  return sample;
}

test("history rehearsal detects broken media, published revisions, and inquiry package references", () => {
  const source = rows();
  assert.deepEqual(relationshipIssues(source), []);
  assert.deepEqual(
    snapshotMediaPaths({ metadata: [mediaUrl, mediaUrl], noMedia: "omitted text" }),
    [mediaUrl],
  );
  source.documents[0]!.publishedId = "missing";
  source.usage = [];
  source.packages[0]!.productId = "other";
  assert.deepEqual(relationshipIssues(source), [
    "invalid inquiry/product/package reference line",
    "invalid publishedId on pages:privacy",
    "missing media metadata or usage on revision r1",
  ]);
});

test("history diff resumes an exact partial transfer and reports divergent existing data", () => {
  const source = rows();
  const partial = { ...source, lines: [], revisions: [] };
  const plan = historyDiff(source, partial);
  assert.equal(plan.matched.documents, 1);
  assert.equal(plan.missing.lines.length, 1);
  assert.equal(plan.missing.revisions.length, 1);
  assert.deepEqual(plan.conflicts, []);
  const modified = { ...partial, documents: [{ ...source.documents[0], version: 2 }] };
  assert.deepEqual(historyDiff(source, modified).conflicts, [
    { kind: "documents", key: "pages:privacy", reason: "different" },
  ]);
  assert.equal(historyHash({ a: 1, b: 2 }), historyHash({ b: 2, a: 1 }));
});

test("rollback replay applies captured row changes at their expected base and refuses partial conflict writes", () => {
  const source = rows();
  const draft = { ...source.documents[0], draftId: "r2", version: 2 };
  const revision = { ...source.revisions[0], id: "r2", number: 2 };
  const newer = { ...source, documents: [draft], revisions: [...source.revisions, revision] };
  const journal = captureHistoryChanges(source, newer);
  const result = reconcileHistoryChanges(source, journal);
  assert.equal(result.applied, 2);
  assert.deepEqual(historyManifest(result.rows), historyManifest(newer));
  assert.equal(reconcileHistoryChanges(result.rows, journal).alreadyApplied, 2);
  const conflicting = { ...source, documents: [{ ...source.documents[0], version: 5 }] };
  const refused = reconcileHistoryChanges(conflicting, journal);
  assert.equal(refused.applied, 0);
  assert.equal(refused.conflicts.length, 1);
  assert.deepEqual(refused.rows, conflicting);
});

test("history scope refuses production, mismatched ownership, and unsafe run identifiers", async () => {
  assert.throws(() => historyInquiryCollections("../GM25"), /Invalid editorial history run ID/);
  const scope = new HistoryScope(runId, "b".repeat(64));
  assert.equal(scope.plan.length, 12);
  await assert.rejects(
    scope.existing({ databaseName: "GM25" } as Db, AbortSignal.timeout(1000)),
    /separate catalog test database/,
  );
  let dropped = 0;
  const foreign = {
    databaseName: "GM25_test",
    listCollections: () => ({
      toArray: async () => [
        { name: scope.names.documents, type: "collection", options: { validator: {} } },
      ],
    }),
    collection: () => ({
      drop: () => {
        dropped++;
      },
    }),
  } as unknown as Db;
  await assert.rejects(
    scope.cleanup(foreign, AbortSignal.timeout(1000)),
    /Ownership or schema differs/,
  );
  assert.equal(dropped, 0);
});
