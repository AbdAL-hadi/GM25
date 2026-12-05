import { isDeepStrictEqual } from "node:util";
import type { Db, Document, IndexDescription } from "mongodb";
import { isCatalogTestDatabase } from "../database/mongodb/settings.js";

export const catalogCollections = {
  products: "catalog_products",
  terms: "catalog_terms",
  packages: "catalog_packages",
} as const;

function text(maxLength: number, nullable = false) {
  return { bsonType: nullable ? ["string", "null"] : "string", maxLength };
}
function shape(properties: Document, required = Object.keys(properties)) {
  return { bsonType: "object", properties, required, additionalProperties: false };
}
const flag = { bsonType: "bool" };
const integer = { bsonType: "int" };
const identifier = text(64);
const ids = { bsonType: "array", items: identifier };
const field = shape({ value: { bsonType: ["string", "null"] }, published: flag });
const translation = shape({
  published: flag,
  fields: shape({
    name: field,
    description: field,
    ingredients: field,
    aliases: shape({
      value: { bsonType: "array", items: { bsonType: "string" } },
      published: flag,
    }),
  }),
});
const documentSchema = (properties: Document, optional: Document = {}) => ({
  $jsonSchema: shape(
    { _id: { bsonType: "objectId" }, ...properties, ...optional },
    Object.keys(properties),
  ),
});

export const catalogSchema: readonly {
  name: string;
  validator: Document;
  indexes: IndexDescription[];
}[] = [
  {
    name: catalogCollections.products,
    validator: documentSchema(
      {
        id: identifier,
        slug: identifier,
        categoryKey: identifier,
        brandKey: identifier,
        useKeys: ids,
        displayUseKeys: ids,
        referenceOrder: integer,
        featuredOrder: { bsonType: ["int", "null"] },
        published: flag,
        approvalScope: { enum: ["development", "approved"] },
        image: text(255, true),
        imagePublished: flag,
        translations: shape({ ar: translation, en: translation }, []),
      },
      { privateNotes: { bsonType: ["string", "null"] } },
    ),
    indexes: [
      { key: { id: 1 }, name: "catalog_product_id", unique: true },
      { key: { slug: 1 }, name: "catalog_product_slug", unique: true },
      {
        key: { published: 1, approvalScope: 1, referenceOrder: 1, id: 1 },
        name: "catalog_publication",
      },
    ],
  },
  {
    name: catalogCollections.terms,
    validator: documentSchema({
      kind: { enum: ["category", "brand", "usage"] },
      id: identifier,
      ar: text(100),
      en: text(100),
      published: flag,
    }),
    indexes: [
      { key: { kind: 1, id: 1 }, name: "catalog_term_key", unique: true },
      { key: { published: 1, kind: 1, id: 1 }, name: "catalog_published_terms" },
    ],
  },
  {
    name: catalogCollections.packages,
    validator: documentSchema({
      id: text(80),
      productId: identifier,
      position: integer,
      sizeKey: identifier,
      amount: { bsonType: ["decimal", "null"] },
      unit: text(8, true),
      sizeAr: text(100),
      sizeEn: text(100),
      packagingAr: text(150, true),
      packagingEn: text(150, true),
      published: flag,
      packagingPublished: flag,
    }),
    indexes: [
      { key: { id: 1 }, name: "catalog_package_id", unique: true },
      { key: { published: 1, position: 1, id: 1 }, name: "catalog_published_packages" },
      { key: { productId: 1, position: 1, id: 1 }, name: "catalog_package_product" },
    ],
  },
];

export async function initializeTestCatalog(db: Db, signal: AbortSignal, maxTimeMS: number) {
  if (!isCatalogTestDatabase(db.databaseName))
    throw new Error("A separate catalog test database is required");
  for (const { name, validator, indexes } of catalogSchema) {
    signal.throwIfAborted();
    const options = { validator, validationLevel: "strict", validationAction: "error" } as const;
    const existing = await db.listCollections({ name }, { nameOnly: false, signal }).next();
    if (!existing) await db.createCollection(name, { ...options, maxTimeMS });
    else if (
      existing.type !== "collection" ||
      !isDeepStrictEqual(existing.options?.validator, validator) ||
      existing.options?.validationLevel !== "strict" ||
      existing.options?.validationAction !== "error"
    )
      throw new Error("Existing catalog validation differs from the schema");
    await db.collection(name).createIndexes(indexes, { maxTimeMS });
  }
}
