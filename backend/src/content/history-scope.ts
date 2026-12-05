import { isDeepStrictEqual } from "node:util";
import type { ClientSession, Db, Document, IndexDescription, MongoClient } from "mongodb";
import {
  catalogOperation,
  catalogSchema,
  fixtureCollections,
  requireCatalogTestDatabase,
} from "../catalog/mongo-catalog.schema.js";
import { editorialFixtureCollections, editorialPlan } from "./mongo-editorial.schema.js";
import { journalNames, journalSchema } from "./editorial-journal.js";
import { inquiryJournalPlan } from "../inquiries/inquiry-journal-data.js";
import {
  historyHash,
  historyKey,
  historyKinds,
  type HistoryKind,
  type HistoryRows,
} from "./history-data.js";

export function historyInquiryCollections(runId: string) {
  if (!/^[a-f0-9]{32}$/.test(runId)) throw new Error("Invalid editorial history run ID");
  return {
    inquiries: `inquiry_refs_it_${runId}`,
    lines: `inquiry_line_refs_it_${runId}`,
    inquiryHistory: `inquiry_history_refs_it_${runId}`,
  };
}

const str = { bsonType: "string" },
  nullableString = { bsonType: ["null", "string"] };
const date = { bsonType: "date" },
  integer = { bsonType: "int" };
function inquirySchema(fields: Document, indexes: IndexDescription[]) {
  return {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: Object.keys(fields),
        additionalProperties: false,
        properties: { _id: { bsonType: "objectId" }, ...fields },
      },
    },
    indexes: [
      { name: "reference_id", key: { id: 1 }, unique: true },
      ...indexes,
    ] as IndexDescription[],
  };
}
const inquirySchemas = {
  inquiries: inquirySchema(
    {
      id: str,
      status: str,
      revision: integer,
      lang: { enum: ["ar", "en"] },
      createdAt: date,
      updatedAt: date,
      submittedAt: { bsonType: ["date", "null"] },
      submittedRevision: { bsonType: ["int", "null"] },
    },
    [],
  ),
  lines: inquirySchema(
    {
      id: str,
      inquiryId: str,
      position: integer,
      productId: str,
      packageId: nullableString,
      mediaUrls: { bsonType: "array", items: str },
    },
    [
      { name: "inquiry_position", key: { inquiryId: 1, position: 1 }, unique: true },
      { name: "inquiry_media", key: { mediaUrls: 1 } },
      { name: "inquiry_product_package", key: { productId: 1, packageId: 1 } },
    ],
  ),
  inquiryHistory: inquirySchema({ id: str, inquiryId: str, status: str, occurredAt: date }, [
    { name: "inquiry_event_order", key: { inquiryId: 1, occurredAt: 1, id: 1 } },
  ]),
};

export class HistoryScope {
  readonly names: Record<HistoryKind | "coordination", string>;
  readonly plan: { name: string; validator: Document; indexes: IndexDescription[] }[];

  constructor(
    private readonly runId: string,
    private readonly snapshotHash: string,
    private readonly rollbackJournal = false,
  ) {
    if (!/^[a-f0-9]{64}$/.test(snapshotHash))
      throw new Error("Invalid editorial history snapshot fingerprint");
    const catalog = fixtureCollections(runId);
    const inquiry = historyInquiryCollections(runId);
    this.names = { ...editorialFixtureCollections(runId), ...catalog, ...inquiry };
    const specs = [
      ...editorialPlan(runId),
      ...catalogSchema.map((schema) => ({ ...schema, name: `${schema.name}_it_${runId}` })),
      ...(Object.keys(inquiry) as (keyof typeof inquiry)[]).map((kind) => ({
        name: inquiry[kind],
        ...inquirySchemas[kind],
      })),
      ...(rollbackJournal ? [...journalSchema(runId), inquiryJournalPlan(runId)] : []),
    ];
    // Written as part of createCollection, so ownership can be proved even if the client disconnects immediately after DDL.
    const description = `VOIC editorial history ${runId} ${snapshotHash}`;
    this.plan = specs.map(({ name, validator, indexes }) => ({
      name,
      indexes,
      validator: { $jsonSchema: { ...validator.$jsonSchema, description } },
    }));
  }

  async existing(db: Db, signal: AbortSignal) {
    requireCatalogTestDatabase(db);
    const metadata = await db.listCollections({}, { nameOnly: false, signal }).toArray();
    const present = metadata.filter(({ name }) => this.plan.some((entry) => entry.name === name));
    for (const { name, type, options } of present) {
      const expected = this.plan.find((entry) => entry.name === name)!;
      if (
        type !== "collection" ||
        !isDeepStrictEqual(options?.validator, expected.validator) ||
        (options?.validationLevel ?? "strict") !== "strict" ||
        (options?.validationAction ?? "error") !== "error"
      )
        throw new Error(`Ownership or schema differs for ${name}`);
    }
    return new Set(present.map(({ name }) => name));
  }

  async initialize(db: Db, signal: AbortSignal, maxTimeMS: number) {
    const existing = await this.existing(db, signal);
    for (const { name, validator, indexes } of this.plan) {
      signal.throwIfAborted();
      if (!existing.has(name))
        await catalogOperation(`createCollection ${name}`, () =>
          db.createCollection(name, {
            validator,
            validationLevel: "strict",
            validationAction: "error",
            maxTimeMS,
          }),
        );
      await catalogOperation(`createIndexes ${name}`, () =>
        db.collection(name).createIndexes(indexes, { maxTimeMS }),
      );
    }
    await db
      .collection(this.names.coordination)
      .updateOne({ key: "editorial" }, { $setOnInsert: { epoch: 0 } }, { upsert: true });
    if (this.rollbackJournal)
      await db
        .collection(journalNames(this.runId).fence)
        .updateOne(
          { key: "rollback" },
          { $setOnInsert: { state: "loading", sequence: 0 } },
          { upsert: true },
        );
  }

  async lockLegacyImport(db: Db, session: ClientSession, signal: AbortSignal) {
    const lock = await db
      .collection(this.names.coordination)
      .updateOne({ key: "editorial" }, { $inc: { epoch: 1 } }, { session });
    if (
      lock.matchedCount !== 1 ||
      (await db
        .collection(journalNames(this.runId).fence)
        .findOne({ key: "rollback" }, { session, signal }))
    )
      throw new Error("Legacy import cannot write to a journal-managed scope");
  }

  async seedJournalBaseline(db: Db, client: MongoClient, signal: AbortSignal, rows: HistoryRows) {
    requireCatalogTestDatabase(db);
    if (
      !this.rollbackJournal ||
      historyHash(rows) !== this.snapshotHash ||
      (await this.existing(db, signal)).size !== this.plan.length
    )
      throw new Error("Journal baseline must match an initialized owned scope");
    return client.withSession((session) =>
      session.withTransaction(
        async () => {
          const lock = await db
            .collection(this.names.coordination)
            .updateOne({ key: "editorial" }, { $inc: { epoch: 1 } }, { session });
          const gate = db.collection(journalNames(this.runId).fence);
          if (
            lock.matchedCount !== 1 ||
            !(await gate.findOne(
              { key: "rollback", state: "loading", sequence: 0 },
              { session, signal },
            ))
          )
            throw new Error("Journal baseline is closed to writes");
          for (const kind of historyKinds) {
            signal.throwIfAborted();
            if (rows[kind].length)
              await db
                .collection(this.names[kind])
                .insertMany(rows[kind], { session, forceServerObjectId: true });
          }
          await gate.updateOne(
            { key: "rollback", state: "loading" },
            { $set: { state: "open" } },
            { session },
          );
        },
        { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } },
      ),
    );
  }

  async read(db: Db, client: MongoClient, signal: AbortSignal): Promise<HistoryRows> {
    const existing = await this.existing(db, signal);
    return client.withSession({ snapshot: true }, async (session) => {
      const rows = {} as HistoryRows;
      for (const kind of historyKinds)
        rows[kind] = existing.has(this.names[kind])
          ? await db
              .collection(this.names[kind])
              .find({}, { session, signal, projection: { _id: 0 } })
              .toArray()
          : [];
      return rows;
    });
  }

  async cleanup(db: Db, signal: AbortSignal) {
    const existing = await this.existing(db, signal);
    if (
      !this.rollbackJournal &&
      (await db.collection(journalNames(this.runId).fence).findOne({ key: "rollback" }, { signal }))
    )
      throw new Error("Legacy cleanup cannot remove a journal-managed scope");
    const deleted: Record<string, number> = {};
    for (const name of existing) {
      signal.throwIfAborted();
      const count = await db.collection(name).countDocuments({});
      await catalogOperation(`drop owned rehearsal collection ${name}`, () =>
        db.collection(name).drop(),
      );
      deleted[name] = count;
    }
    return deleted;
  }
}

export function historyDiff(source: HistoryRows, target: HistoryRows) {
  const missing = {} as HistoryRows;
  const conflicts: { kind: HistoryKind; key: string; reason: "different" | "target-only" }[] = [];
  const matched = {} as Record<HistoryKind, number>;
  for (const kind of historyKinds) {
    const wanted = new Map(source[kind].map((doc) => [historyKey(kind, doc), doc]));
    const existing = new Map(target[kind].map((doc) => [historyKey(kind, doc), doc]));
    missing[kind] = [];
    matched[kind] = 0;
    for (const [key, doc] of wanted) {
      const comparison = existing.get(key);
      if (!comparison) missing[kind].push(doc);
      else if (historyHash(doc) === historyHash(comparison)) matched[kind]++;
      else conflicts.push({ kind, key, reason: "different" });
    }
    for (const key of existing.keys())
      if (!wanted.has(key)) conflicts.push({ kind, key, reason: "target-only" });
  }
  return { missing, matched, conflicts };
}
