import { ConflictException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { setTimeout as delay } from "node:timers/promises";
import {
  Decimal128,
  MongoError,
  MongoServerError,
  type ClientSession,
  type Db,
  type Document,
} from "mongodb";
import {
  CatalogPackage,
  CatalogProduct,
  CatalogTerm,
  CatalogTranslation,
} from "../catalog/catalog.entities.js";
import {
  catalogCollections,
  fixtureCollections,
  requireCatalogTestDatabase,
  type CatalogCollections,
} from "../catalog/mongo-catalog.schema.js";
import { MongoConnection } from "../database/mongodb/connection.js";
import { ATLAS_DATABASE, CATALOG_TEST_DATABASE } from "../database/mongodb/settings.js";
import {
  inquiryJournalCollection,
  type InquiryJournalChange,
  type JournaledInquiry,
} from "../inquiries/inquiry-journal-data.js";
import {
  ContentDocument,
  ContentMedia,
  ContentMediaUsage,
  ContentRevision,
  EditorialEvent,
} from "./content.entities.js";
import type { EditorialEntity, EditorialRecord, EditorialUnit } from "./editorial-storage.js";
import { publicEditorialDocs } from "./editorial-workflow.js";
import { historyInquiryCollections } from "./history-scope.js";
import { snapshotMediaPaths } from "./history-data.js";
import {
  journalEditorial,
  journalNames,
  journalOperation,
  type EditorialFence,
  type EditorialOperation,
} from "./editorial-journal.js";
import {
  editorialCollections,
  editorialFixtureCollections,
  type EditorialCollections,
} from "./mongo-editorial.schema.js";

const contentConflict = () => new ConflictException({ code: "CONTENT_CONFLICT" });

class MongoEditorialUnit implements EditorialUnit {
  private readonly names: Map<Function, string>;
  constructor(
    private readonly db: Db,
    private readonly session: ClientSession,
    private readonly signal: AbortSignal,
    private readonly maxTimeMS: number,
    private readonly content: EditorialCollections,
    private readonly catalog: CatalogCollections,
    private readonly writable: boolean,
    private readonly inquiryLines?: string,
  ) {
    this.names = new Map<Function, string>([
      [ContentDocument, content.documents],
      [ContentRevision, content.revisions],
      [ContentMedia, content.media],
      [ContentMediaUsage, content.usage],
      [EditorialEvent, content.events],
      [CatalogProduct, catalog.products],
      [CatalogTerm, catalog.terms],
      [CatalogPackage, catalog.packages],
    ]);
  }

  private collection(entity: Function) {
    const name = this.names.get(entity);
    if (!name) throw new Error("Unsupported editorial record type");
    return this.db.collection(name);
  }

  private readOptions() {
    return {
      session: this.session,
      signal: this.signal,
      maxTimeMS: this.maxTimeMS,
      projection: { _id: 0 },
    };
  }

  private writeOptions() {
    if (!this.writable) throw new Error("A scoped editorial transaction is required for writes");
    this.signal.throwIfAborted();
    return { session: this.session };
  }

  private decode<T extends EditorialRecord>(entity: EditorialEntity<T>, doc: Document): T {
    if (entity === CatalogPackage)
      return { ...doc, amount: doc.amount?.toString() ?? null } as unknown as T;
    if (entity === CatalogProduct) {
      const { translations: _, ...fields } = doc;
      return fields as T;
    }
    return doc as T;
  }

  private encode(entity: Function, fields: Document): Document {
    if (entity === CatalogPackage && typeof fields.amount === "string")
      return { ...fields, amount: Decimal128.fromString(fields.amount) };
    return fields;
  }

  async find<T extends EditorialRecord>(
    entity: EditorialEntity<T>,
    options?: {
      where?: Partial<NoInfer<T>>;
      order?: Partial<Record<keyof T, "ASC" | "DESC">>;
    },
  ): Promise<T[]> {
    const sort = Object.fromEntries(
      Object.entries(options?.order ?? {}).map(([key, order]) => [
        key,
        order === "ASC" ? (1 as const) : (-1 as const),
      ]),
    );
    const records = await this.collection(entity)
      .find(options?.where ?? {}, { ...this.readOptions(), sort })
      .toArray();
    return records.map((doc) => this.decode(entity, doc));
  }

  async findOneBy<T extends EditorialRecord>(
    entity: EditorialEntity<T>,
    filter: Partial<NoInfer<T>>,
  ): Promise<T | null> {
    if (entity === CatalogTranslation) {
      const { productId, locale } = filter as Partial<CatalogTranslation>;
      if (!productId || (locale !== "ar" && locale !== "en"))
        throw new Error("Translation identity is required");
      const product = await this.collection(CatalogProduct).findOne(
        { id: productId },
        this.readOptions(),
      );
      const value = product?.translations?.[locale];
      return value ? ({ productId, locale, ...value } as T) : null;
    }
    const doc = await this.collection(entity).findOne(filter, this.readOptions());
    return doc ? this.decode(entity, doc) : null;
  }

  async findOneByOrFail<T extends EditorialRecord>(
    entity: EditorialEntity<T>,
    filter: Partial<NoInfer<T>>,
  ): Promise<T> {
    const value = await this.findOneBy(entity, filter);
    if (!value) throw new Error("Required editorial record is missing");
    return value;
  }

  async insert<T extends EditorialRecord>(entity: EditorialEntity<T>, row: NoInfer<T>) {
    if (entity === CatalogTranslation) {
      const value = row as CatalogTranslation;
      return this.putTranslation(value.productId, value.locale, value);
    }
    const document = entity === CatalogProduct ? { ...row, translations: {} } : row;
    await this.collection(entity).insertOne(this.encode(entity, document), this.writeOptions());
  }

  async update<T extends EditorialRecord>(
    entity: EditorialEntity<T>,
    filter: Partial<NoInfer<T>>,
    row: Partial<NoInfer<T>>,
  ) {
    if (entity === CatalogTranslation) {
      const { productId, locale } = filter as Partial<CatalogTranslation>;
      if (!productId || !locale) throw new Error("Translation identity is required");
      return this.putTranslation(productId, locale, row as unknown as CatalogTranslation);
    }
    await this.collection(entity).updateOne(
      filter,
      { $set: this.encode(entity, row) },
      this.writeOptions(),
    );
  }

  private async putTranslation(productId: string, locale: string, value: CatalogTranslation) {
    if (!productId || (locale !== "ar" && locale !== "en"))
      throw new Error("Translation identity is required");
    const result = await this.collection(CatalogProduct).updateOne(
      { id: productId },
      {
        $set: {
          [`translations.${locale}`]: { published: value.published, fields: value.fields },
        },
      },
      this.writeOptions(),
    );
    if (result.matchedCount !== 1) throw new Error("Translation product is missing");
  }

  clearFeatured() {
    return this.collection(CatalogProduct).updateMany(
      { featuredOrder: { $ne: null } },
      { $set: { featuredOrder: null } },
      this.writeOptions(),
    );
  }

  async saveDocument(next: ContentDocument, expected: ContentDocument) {
    const { key, version, archived, draftId, publishedId, reviewId, approvalScope, approvedBy } =
      expected;
    const result = await this.collection(ContentDocument).replaceOne(
      { key, version, archived, draftId, publishedId, reviewId, approvalScope, approvedBy },
      next,
      this.writeOptions(),
    );
    if (result.matchedCount !== 1) throw contentConflict();
  }

  async saveMedia(next: ContentMedia, { id, version, archived }: ContentMedia) {
    const result = await this.collection(ContentMedia).replaceOne(
      { id, version, archived },
      next,
      this.writeOptions(),
    );
    if (result.matchedCount !== 1) throw contentConflict();
  }

  async deleteMedia({ id, version, archived }: ContentMedia) {
    const result = await this.collection(ContentMedia).deleteOne(
      { id, version, archived },
      this.writeOptions(),
    );
    if (result.deletedCount !== 1) throw contentConflict();
  }

  async hasInquiryMediaReference(url: string) {
    if (!this.writable) throw new Error("Inquiry reference checks require a scoped rehearsal");
    // Phase three fixtures have no inquiries. The history rehearsal supplies its verified reference projection.
    if (!this.inquiryLines) return false;
    return (
      (await this.db
        .collection(this.inquiryLines)
        .findOne({ mediaUrls: url }, this.readOptions())) !== null
    );
  }

  async protectPublishedProductReferences(id: string) {
    const docs = await this.collection(ContentDocument)
      .find(
        { kind: { $in: ["recipes", "pages"] }, archived: false, publishedId: { $ne: null } },
        this.readOptions(),
      )
      .toArray();
    const revisions = await this.revisions(docs.map(({ publishedId }) => publishedId));
    if (
      revisions.some(
        ({ body }) => body.productIds?.includes(id) || body.featuredProductIds?.includes(id),
      )
    )
      throw new ConflictException({ code: "CONTENT_REFERENCE" });
  }

  async revisions(ids: string[]) {
    if (!ids.length) return [];
    const docs = await this.collection(ContentRevision)
      .find({ id: { $in: ids } }, this.readOptions())
      .toArray();
    return docs.map((doc) => this.decode(ContentRevision, doc));
  }

  async coordinate() {
    const result = await this.db
      .collection(this.content.coordination)
      .updateOne({ key: "editorial" }, { $inc: { epoch: 1 } }, this.writeOptions());
    if (result.matchedCount !== 1) throw new ServiceUnavailableException();
  }
}

function hasLabel(error: unknown, label: string) {
  return error instanceof MongoError && error.hasErrorLabel(label);
}

async function commitEditorial(session: ClientSession, signal: AbortSignal) {
  let ambiguous = false;
  for (let attempt = 0; attempt < 3 && !signal.aborted; attempt++) {
    try {
      return await session.commitTransaction();
    } catch (error) {
      if (hasLabel(error, "UnknownTransactionCommitResult")) ambiguous = true;
      else if (ambiguous) break;
      else throw error;
    }
  }
  // Only the commit is retried when the server's outcome is unknown.
  throw new ServiceUnavailableException();
}

export class MongoEditorialStore {
  private readonly content: EditorialCollections;
  private readonly catalog: CatalogCollections;
  private readonly inquiryLines?: string;
  private readonly rollbackJournal: boolean;
  constructor(
    private readonly connection: MongoConnection,
    private readonly runId?: string,
    options: { useInquiryReferences?: boolean; rollbackJournal?: boolean } = {},
  ) {
    if (options.useInquiryReferences && !runId)
      throw new Error("Inquiry references require a history rehearsal scope");
    if (options.useInquiryReferences && runId)
      this.inquiryLines = historyInquiryCollections(runId).lines;
    if (options.rollbackJournal && !runId)
      throw new Error("Editorial journal requires an isolated scope");
    this.rollbackJournal = options.rollbackJournal ?? false;
    this.content = runId === undefined ? editorialCollections : editorialFixtureCollections(runId);
    this.catalog = runId === undefined ? catalogCollections : fixtureCollections(runId);
  }

  read<T>(work: (unit: EditorialUnit) => Promise<T>): Promise<T> {
    return this.connection.run(async (db, client, signal, maxTimeMS) => {
      if (this.runId) requireCatalogTestDatabase(db);
      else if (![ATLAS_DATABASE, CATALOG_TEST_DATABASE].includes(db.databaseName))
        throw new ServiceUnavailableException();
      if (!this.runId) {
        const collections = await db.listCollections({}, { nameOnly: true, signal }).toArray();
        if (
          !Object.values(this.content).every((name) =>
            collections.some((entry) => entry.name === name && entry.type === "collection"),
          )
        )
          throw new ServiceUnavailableException();
      }
      return client.withSession({ snapshot: true }, (session) =>
        work(
          new MongoEditorialUnit(db, session, signal, maxTimeMS, this.content, this.catalog, false),
        ),
      );
    });
  }

  publicDocs(production: boolean, kind: "recipes" | "pages", query: unknown, id?: string) {
    return publicEditorialDocs((work) => this.read(work), production, kind, query, id);
  }

  publicMediaMetadata(production: boolean, filename: string) {
    return this.read(async (unit) => {
      const media = await unit.findOneBy(ContentMedia, { filename, archived: false });
      if (!media) throw new NotFoundException();
      const usage = await unit.find(ContentMediaUsage, { where: { mediaId: media.id } });
      for (const { documentKey, revisionId } of usage) {
        const doc = await unit.findOneBy(ContentDocument, { key: documentKey });
        if (
          doc?.publishedId === revisionId &&
          !doc.archived &&
          (!production || doc.approvalScope === "approved")
        )
          return media;
      }
      throw new NotFoundException();
    });
  }

  async write<T>(
    work: (unit: EditorialUnit) => Promise<T>,
    operation?: EditorialOperation,
  ): Promise<T> {
    if (this.rollbackJournal !== Boolean(operation))
      throw new Error("Journaled editorial writes require an operation identity");
    return this.transaction((unit, db, session, signal) =>
      operation && this.runId
        ? journalEditorial(
            db,
            session,
            signal,
            this.runId,
            this.content,
            this.catalog,
            operation,
            () => work(unit),
          )
        : work(unit),
    );
  }

  assertJournalOpen() {
    const runId = this.runId;
    if (!runId || !this.rollbackJournal)
      throw new Error("Upload requires a journal-managed rehearsal scope");
    return this.connection.run(async (db, _client, signal) => {
      requireCatalogTestDatabase(db);
      if (
        !(await db
          .collection<EditorialFence>(journalNames(runId).fence)
          .findOne({ key: "rollback", state: "open" }, { signal }))
      )
        throw new ServiceUnavailableException({ code: "EDITORIAL_WRITES_FROZEN" });
    });
  }

  writeInquiry(
    operation: EditorialOperation,
    id: string,
    type: InquiryJournalChange["type"],
    mutate: (current: JournaledInquiry | null, catalog: EditorialUnit) => Promise<JournaledInquiry>,
  ) {
    const runId = this.runId;
    if (!runId || !this.rollbackJournal || !this.inquiryLines)
      throw new Error(
        "Inquiry writes require journal and reference protection in an isolated scope",
      );
    return this.transaction((unit, db, session, signal) =>
      journalOperation(db, session, signal, runId, operation, async (repeat) => {
        const records = db.collection<JournaledInquiry>(inquiryJournalCollection(runId));
        const refs = historyInquiryCollections(runId);
        const options = { session, signal, projection: { _id: 0 } };
        const before = await records.findOne({ id }, options);
        if (repeat) {
          if (!before) throw new Error("Journaled inquiry is missing");
          return { result: before, changes: [] };
        }
        const after = await mutate(before, unit);
        if (after.id !== id || after.record.id !== id) throw new Error("Inquiry identity changed");
        if (before) {
          const result = await records.replaceOne(
            { id, "record.revision": before.record.revision },
            after,
            { session },
          );
          if (result.matchedCount !== 1) throw new ConflictException({ code: "INQUIRY_CONFLICT" });
        } else {
          if (await db.collection(refs.inquiries).findOne({ id }, options))
            throw new ConflictException({ code: "INQUIRY_CONFLICT" });
          await records.insertOne(after, { session, forceServerObjectId: true });
        }

        const { status, revision, lang, createdAt, updatedAt, submittedAt, submittedRevision } =
          after.record;
        await db
          .collection(refs.inquiries)
          .replaceOne(
            { id },
            { id, status, revision, lang, createdAt, updatedAt, submittedAt, submittedRevision },
            { session, upsert: true },
          );
        // Keep the same projection the editorial store already uses for media reference checks.
        await db.collection(refs.lines).deleteMany({ inquiryId: id }, { session });
        const lines = after.lines.map(
          ({ id, inquiryId, position, productId, packageId, snapshot }) => ({
            id,
            inquiryId,
            position,
            productId,
            packageId,
            mediaUrls: snapshotMediaPaths(snapshot),
          }),
        );
        for (const line of lines)
          for (const url of line.mediaUrls) {
            if (
              url.startsWith("/api/v1/media/") &&
              !(await unit.findOneBy(ContentMedia, { url, archived: false }))
            )
              throw new ConflictException({ code: "INQUIRY_UNAVAILABLE" });
          }
        if (lines.length)
          await db.collection(refs.lines).insertMany(lines, { session, forceServerObjectId: true });
        const history = after.history.slice(before?.history.length ?? 0);
        if (history.length)
          await db
            .collection(refs.inquiryHistory)
            .insertMany(history, { session, forceServerObjectId: true });
        return { result: after, changes: [], inquiry: { type, before, after } };
      }),
    );
  }

  freezeWrites() {
    const runId = this.runId;
    if (!this.rollbackJournal || !runId)
      throw new Error("Editorial write freeze requires a journaled rehearsal scope");
    return this.transaction(async (_unit, db, session) => {
      const fence = await db
        .collection<EditorialFence>(journalNames(runId).fence)
        .findOneAndUpdate(
          { key: "rollback", state: { $in: ["open", "frozen"] } },
          { $set: { state: "frozen" } },
          { session, returnDocument: "after", projection: { _id: 0 } },
        );
      if (!fence) throw new ServiceUnavailableException({ code: "EDITORIAL_FENCE_MISSING" });
      return fence;
    });
  }

  private async transaction<T>(
    work: (unit: EditorialUnit, db: Db, session: ClientSession, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (!this.runId)
      throw new Error("MongoDB editorial writes require an isolated rehearsal scope");
    return this.connection.run(async (db, client, signal, maxTimeMS) => {
      requireCatalogTestDatabase(db);
      if (
        this.inquiryLines &&
        !(await db
          .listCollections({ name: this.inquiryLines }, { nameOnly: true, signal })
          .hasNext())
      )
        throw new ServiceUnavailableException();
      return client.withSession(async (session) => {
        for (let attempt = 0; attempt < 6 && !signal.aborted; attempt++) {
          session.startTransaction({
            readConcern: { level: "snapshot" },
            writeConcern: { w: "majority" },
            maxCommitTimeMS: maxTimeMS,
          });
          try {
            const unit = new MongoEditorialUnit(
              db,
              session,
              signal,
              maxTimeMS,
              this.content,
              this.catalog,
              true,
              this.inquiryLines,
            );
            // A shared write first prevents stale checks across related documents, media and catalog records.
            await unit.coordinate();
            if (
              !this.rollbackJournal &&
              this.runId &&
              (await db
                .collection(journalNames(this.runId).fence)
                .findOne({ key: "rollback" }, { session, signal, projection: { _id: 1 } }))
            )
              throw new ServiceUnavailableException({ code: "EDITORIAL_JOURNAL_REQUIRED" });
            const result = await work(unit, db, session, signal);
            await commitEditorial(session, signal);
            return result;
          } catch (error) {
            if (session.inTransaction()) await session.abortTransaction().catch(() => {});
            if (hasLabel(error, "TransientTransactionError")) {
              if (attempt < 5 && !signal.aborted)
                await delay(Math.min(800, 70 * 2 ** attempt), undefined, { signal }).catch(
                  () => {},
                );
              continue;
            }
            if (error instanceof MongoServerError && error.code === 11000)
              throw new ConflictException({ code: "CONTENT_UNIQUE" });
            throw error;
          }
        }
        throw new ServiceUnavailableException();
      });
    });
  }
}
