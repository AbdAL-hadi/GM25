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
import {
  ContentDocument,
  ContentMedia,
  ContentMediaUsage,
  ContentRevision,
  EditorialEvent,
} from "./content.entities.js";
import type { EditorialEntity, EditorialRecord, EditorialUnit } from "./editorial-storage.js";
import { publicEditorialDocs } from "./editorial-workflow.js";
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

  async hasInquiryMediaReference() {
    // The write scope has no customer inquiries. Nothing here authorizes canonical media deletion.
    if (!this.writable) throw new Error("Inquiry reference checks require a scoped rehearsal");
    return false;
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
  constructor(
    private readonly connection: MongoConnection,
    private readonly runId?: string,
  ) {
    this.content = runId === undefined ? editorialCollections : editorialFixtureCollections(runId);
    this.catalog = runId === undefined ? catalogCollections : fixtureCollections(runId);
  }

  read<T>(work: (unit: EditorialUnit) => Promise<T>): Promise<T> {
    return this.connection.run(async (db, client, signal, maxTimeMS) => {
      requireCatalogTestDatabase(db);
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

  async write<T>(work: (unit: EditorialUnit) => Promise<T>): Promise<T> {
    if (!this.runId)
      throw new Error("MongoDB editorial writes require an isolated rehearsal scope");
    return this.connection.run((db, client, signal, maxTimeMS) => {
      requireCatalogTestDatabase(db);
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
            );
            // A shared write first prevents stale checks across related documents, media and catalog records.
            await unit.coordinate();
            const result = await work(unit);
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
