import { In, type EntityManager } from "typeorm";
import {
  CatalogProduct,
  type CatalogPackage,
  type CatalogTerm,
  type CatalogTranslation,
} from "../catalog/catalog.entities.js";
import {
  ContentRevision,
  ContentDocument,
  ContentMedia,
  type ContentMediaUsage,
  type EditorialEvent,
} from "./content.entities.js";

export type EditorialRecord =
  | ContentDocument
  | ContentRevision
  | ContentMedia
  | ContentMediaUsage
  | EditorialEvent
  | CatalogProduct
  | CatalogPackage
  | CatalogTerm
  | CatalogTranslation;
export type EditorialEntity<T extends EditorialRecord> = new () => T;

export interface EditorialUnit {
  find<T extends EditorialRecord>(
    entity: EditorialEntity<T>,
    options?: { where?: Partial<NoInfer<T>>; order?: Partial<Record<keyof T, "ASC" | "DESC">> },
  ): Promise<T[]>;
  findOneBy<T extends EditorialRecord>(
    entity: EditorialEntity<T>,
    filter: Partial<NoInfer<T>>,
  ): Promise<T | null>;
  findOneByOrFail<T extends EditorialRecord>(
    entity: EditorialEntity<T>,
    filter: Partial<NoInfer<T>>,
  ): Promise<T>;
  insert<T extends EditorialRecord>(entity: EditorialEntity<T>, row: NoInfer<T>): Promise<unknown>;
  update<T extends EditorialRecord>(
    entity: EditorialEntity<T>,
    filter: Partial<NoInfer<T>>,
    row: Partial<NoInfer<T>>,
  ): Promise<unknown>;
  clearFeatured(): Promise<unknown>;
  saveDocument(next: ContentDocument, expected: ContentDocument): Promise<unknown>;
  saveMedia(next: ContentMedia, expected: ContentMedia): Promise<unknown>;
  deleteMedia(expected: ContentMedia): Promise<unknown>;
  hasInquiryMediaReference(url: string): Promise<boolean>;
  protectPublishedProductReferences(id: string): Promise<void>;
  revisions(ids: string[]): Promise<ContentRevision[]>;
}

export function mysqlEditorialUnit(manager: EntityManager): EditorialUnit {
  return {
    find: (entity, options) => manager.find(entity, options as never),
    findOneBy: (entity, filter) => manager.findOneBy(entity, filter as never),
    findOneByOrFail: (entity, filter) => manager.findOneByOrFail(entity, filter as never),
    insert: (entity, row) => manager.insert(entity, row as never),
    update: (entity, filter, row) => manager.update(entity, filter as never, row as never),
    clearFeatured: () =>
      manager.createQueryBuilder().update(CatalogProduct).set({ featuredOrder: null }).execute(),
    saveDocument: (next) => manager.save(ContentDocument, next),
    saveMedia: (next) => manager.save(ContentMedia, next),
    deleteMedia: (expected) => manager.delete(ContentMedia, { id: expected.id }),
    async hasInquiryMediaReference(url) {
      const [snapshots] = await manager.query(
        "SELECT COUNT(*) n FROM customer_inquiry_lines WHERE CAST(snapshot AS CHAR) LIKE ?",
        [`%${url.replace(/[\\%_]/g, "\\$&")}%`],
      );
      return Number(snapshots.n) !== 0;
    },
    // Keep existing MySQL behavior. Scoped Mongo publication enforces currently published product references.
    async protectPublishedProductReferences() {},
    revisions: (ids) =>
      ids.length ? manager.findBy(ContentRevision, { id: In(ids) }) : Promise.resolve([]),
  };
}
