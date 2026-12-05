import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { createHash } from "node:crypto";
import type { ClientSession, Db, Document, IndexDescription } from "mongodb";
import type { CatalogCollections } from "../catalog/mongo-catalog.schema.js";
import { historyKinds, type HistoryRows } from "./history-data.js";
import { captureHistoryChanges, type HistoryChange } from "./history-rollback.js";
import type { EditorialCollections } from "./mongo-editorial.schema.js";
import type { InquiryJournalChange } from "../inquiries/inquiry-journal-data.js";
import type { RollbackFile } from "./rollback-files.js";

export type EditorialOperation = {
  actorId: string;
  requestKey: string;
  fingerprint: string;
  approval?: { bothLocales: boolean; legal: boolean };
  files?: RollbackFile[];
};
export type EditorialJournalEvent = EditorialOperation & {
  id: string;
  sequence: number;
  recordedAt: Date;
  changes: HistoryChange[];
  inquiry?: InquiryJournalChange;
};
export type EditorialFence = {
  key: "rollback";
  state: "loading" | "open" | "frozen";
  sequence: number;
};

export function journalNames(runId: string) {
  if (!/^[a-f0-9]{32}$/.test(runId)) throw new Error("Invalid editorial journal scope");
  return { journal: `content_changes_it_${runId}`, fence: `content_fence_it_${runId}` };
}

export function journalSchema(runId: string) {
  const names = journalNames(runId);
  const string = { bsonType: "string" },
    positive = { bsonType: "int", minimum: 1 };
  const schema = (fields: Document, optional: Document = {}) => ({
    $jsonSchema: {
      bsonType: "object",
      additionalProperties: false,
      properties: { _id: { bsonType: "objectId" }, ...fields, ...optional },
      required: Object.keys(fields),
    },
  });
  const specs: { name: string; validator: Document; indexes: IndexDescription[] }[] = [
    {
      name: names.journal,
      validator: schema(
        {
          id: string,
          sequence: positive,
          actorId: string,
          requestKey: string,
          fingerprint: { bsonType: "string", pattern: "^[0-9a-f]{64}$" },
          recordedAt: { bsonType: "date" },
          changes: { bsonType: "array", items: { bsonType: "object" } },
        },
        {
          approval: {
            bsonType: "object",
            additionalProperties: false,
            required: ["bothLocales", "legal"],
            properties: { bothLocales: { bsonType: "bool" }, legal: { bsonType: "bool" } },
          },
          inquiry: { bsonType: "object" },
          files: { bsonType: "array", minItems: 1, maxItems: 1, items: { bsonType: "object" } },
        },
      ),
      indexes: [
        { name: "journal_id", key: { id: 1 }, unique: true },
        { name: "journal_sequence", key: { sequence: 1 }, unique: true },
      ],
    },
    {
      name: names.fence,
      validator: schema({
        key: { enum: ["rollback"] },
        state: { enum: ["loading", "open", "frozen"] },
        sequence: { bsonType: "int", minimum: 0 },
      }),
      indexes: [{ name: "fence_key", key: { key: 1 }, unique: true }],
    },
  ];
  return specs;
}

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export function editorialOperationId(operation: EditorialOperation): string {
  if (
    !uuid.test(operation.actorId) ||
    !uuid.test(operation.requestKey) ||
    !/^[a-f0-9]{64}$/.test(operation.fingerprint)
  )
    throw new Error("Stable editorial actor, request key and fingerprint are required");
  return `${operation.actorId}:${operation.requestKey}`;
}

export function journalObjectId(namespace: string, identity: string) {
  const digest = createHash("sha256").update(`${namespace}:${identity}`).digest("hex");
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

async function journalSnapshot(
  db: Db,
  session: ClientSession,
  signal: AbortSignal,
  editorial: EditorialCollections,
  catalog: CatalogCollections,
): Promise<HistoryRows> {
  const names: Partial<Record<keyof HistoryRows, string>> = {
    documents: editorial.documents,
    revisions: editorial.revisions,
    media: editorial.media,
    usage: editorial.usage,
    events: editorial.events,
    ...catalog,
  };
  const data = {} as HistoryRows;
  for (const kind of historyKinds) {
    const name = names[kind];
    data[kind] = !name
      ? []
      : await db
          .collection(name)
          .find({}, { session, signal, projection: { _id: 0 }, limit: 1001 })
          .toArray();
    if (data[kind].length > 1000)
      throw new ServiceUnavailableException({ code: "EDITORIAL_JOURNAL_SCOPE_LIMIT" });
  }
  return data;
}

// The caller holds the scoped editorial coordination lock and owns the session.
export async function journalEditorial<T>(
  db: Db,
  session: ClientSession,
  signal: AbortSignal,
  runId: string,
  editorial: EditorialCollections,
  catalog: CatalogCollections,
  operation: EditorialOperation,
  work: () => Promise<T>,
) {
  return journalOperation(db, session, signal, runId, operation, async (repeated) => {
    const before = await journalSnapshot(db, session, signal, editorial, catalog);
    const result = await work();
    const after = await journalSnapshot(db, session, signal, editorial, catalog);
    const changes = captureHistoryChanges(before, after);
    const receipt = after.events.find(
      (entry) => entry.actorId === operation.actorId && entry.requestKey === operation.requestKey,
    );
    if (!receipt || receipt.fingerprint !== operation.fingerprint)
      throw new Error("Editorial operation did not create a matching receipt");
    if (changes.length && !repeated) {
      const receipts = changes.filter((change) => change.kind === "events");
      if (receipts.length !== 1 || receipts[0]?.before || receipts[0]?.after?.id !== receipt.id)
        throw new Error("Editorial mutation requires exactly one new matching receipt");
    }
    return { result, changes };
  });
}

export async function journalOperation<T>(
  db: Db,
  session: ClientSession,
  signal: AbortSignal,
  runId: string,
  operation: EditorialOperation,
  work: (
    repeated: boolean,
  ) => Promise<{ result: T; changes: HistoryChange[]; inquiry?: InquiryJournalChange }>,
): Promise<T> {
  const id = editorialOperationId(operation);
  const names = journalNames(runId);
  const guard = db.collection<EditorialFence>(names.fence);
  const journal = db.collection<EditorialJournalEvent>(names.journal);
  const fence = await guard.findOne({ key: "rollback" }, { session, signal });
  if (fence?.state !== "open")
    throw new ServiceUnavailableException({ code: "EDITORIAL_WRITES_FROZEN" });
  const existing = await journal.findOne({ id }, { session, signal });
  if (existing && existing.fingerprint !== operation.fingerprint)
    throw new ConflictException({ code: "IDEMPOTENCY_CONFLICT" });
  const { result, changes, inquiry } = await work(!!existing);
  if (existing) {
    if (changes.length || inquiry) throw new ConflictException({ code: "IDEMPOTENCY_CONFLICT" });
    return result;
  }
  if (!changes.length && !inquiry) return result;
  const bumped = await guard.findOneAndUpdate(
    { key: "rollback", state: "open", sequence: fence.sequence },
    { $inc: { sequence: 1 } },
    { session, returnDocument: "after" },
  );
  if (!bumped) throw new ServiceUnavailableException({ code: "EDITORIAL_WRITES_FROZEN" });
  // An insert or validator failure here must abort the business changes and the sequence increment.
  await journal.insertOne(
    {
      ...operation,
      id,
      sequence: bumped.sequence,
      recordedAt: new Date(),
      changes,
      ...(inquiry && { inquiry }),
    },
    { session },
  );
  return result;
}
