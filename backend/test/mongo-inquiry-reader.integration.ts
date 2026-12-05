import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { MongoConnection } from "../src/database/mongodb/connection.js";
import { loadMongoEnvironment, testMongoSettings } from "../src/database/mongodb/settings.js";
import { inquiryJournalPlan } from "../src/inquiries/inquiry-journal-data.js";
import { MongoInquiryReader } from "../src/inquiries/mongo-inquiry.reader.js";

test("Mongo inquiry reader preserves owner, detail, counts, filters and pagination on Atlas", async () => {
  const run = randomBytes(16).toString("hex");
  const plan = inquiryJournalPlan(run);
  const connection = new MongoConnection(testMongoSettings(loadMongoEnvironment()));
  let owned = false;
  try {
    await connection.run(async (db) => {
      assert.equal(await db.listCollections({ name: plan.name }, { nameOnly: true }).hasNext(), false);
      await db.createCollection(plan.name, { validator: plan.validator,
        validationLevel: "strict", validationAction: "error" });
      owned = true;
      await db.collection(plan.name).createIndexes(plan.indexes);
      const userId = randomUUID();
      const id = randomUUID();
      const now = new Date();
      await db.collection(plan.name).insertOne({
        id,
        record: {
          id, userId, creationKey: randomUUID(), reference: "VOIC-TEST123",
          status: "submitted", revision: 3, lang: "ar",
          fields: { kind: "individual", name: "Fixture", company: "", destination: "PS",
            phone: "", notes: "" },
          contactEmail: "fixture@example.test", submissionKey: randomUUID(),
          submittedRevision: 2, createdAt: now, updatedAt: now, submittedAt: now,
        },
        lines: [{ id: randomUUID(), inquiryId: id, position: 0, productId: "ghazal",
          packageId: null, quantity: "2.000", unit: "kg", requirements: "", snapshot: null }],
        history: [{ id: randomUUID(), inquiryId: id, status: "submitted", occurredAt: now }],
        actions: [], audits: [], messages: [],
        notifications: [{ id: randomUUID(), inquiryId: id, audience: "customer",
          recipient: "fixture@example.test", eventId: "submission", kind: "submission",
          state: "pending", attempts: 0, nextAttemptAt: now }],
      });
      const reader = new MongoInquiryReader(connection, run);
      assert.deepEqual(await reader.customerCounts(userId), { draft: 0, submitted: 1, total: 1 });
      assert.deepEqual(await reader.customerCounts(randomUUID()), { draft: 0, submitted: 0, total: 0 });
      const list = await reader.customerList(userId, { q: "TEST", status: "submitted",
        sort: "desc", page: "1", pageSize: "1" });
      assert.equal(list.total, 1);
      assert.equal(list.items[0]?.id, id);
      assert.equal((await reader.customerList(userId, { status: "draft" })).total, 0);
      const detail = await reader.customerDetail(userId, id);
      assert.equal(detail.revision, 3);
      assert.equal(detail.items[0]?.quantity, 2);
      assert.equal(detail.historyPagination.total, 1);
      assert.equal(detail.notifications[0]?.state, "pending");
      await assert.rejects(reader.customerDetail(randomUUID(), id),
        (error: unknown) => !!error && typeof error === "object" && "getStatus" in error &&
          typeof error.getStatus === "function" && error.getStatus() === 404);
      await assert.rejects(reader.customerList(userId, { q: ".*" }));
    });
  } finally {
    try {
      if (owned) await connection.run((db) => db.dropCollection(plan.name));
    } finally { await connection.onApplicationShutdown(); }
  }
});
