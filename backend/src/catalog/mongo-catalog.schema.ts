import { isDeepStrictEqual } from "node:util";
import type { Db, Document, IndexDescription } from "mongodb";
import { isCatalogTestDatabase } from "../database/mongodb/settings.js";

export const catalogCollections = {
  products: "catalog_products",
  terms: "catalog_terms",
  packages: "catalog_packages",
} as const;

export type CatalogCollections = Record<keyof typeof catalogCollections, string>;

export function fixtureCollections(runId: string): CatalogCollections {
  if (!/^[a-f0-9]{32}$/.test(runId)) throw new Error("Invalid catalog fixture run identifier");
  return {
    products: `${catalogCollections.products}_it_${runId}`,
    terms: `${catalogCollections.terms}_it_${runId}`,
    packages: `${catalogCollections.packages}_it_${runId}`,
  };
}

export function requireCatalogTestDatabase(db: Db) {
  if (!isCatalogTestDatabase(db.databaseName))
    throw new Error("A separate catalog test database is required (GM25_test)");
}

export class CatalogOperationError extends Error {}

export async function catalogOperation<T>(operation: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error && typeof error.code === "number"
        ? error.code
        : undefined;
    if (code === 13)
      throw new CatalogOperationError(
        `${operation} denied. The test account needs this privilege on GM25_test.`,
      );
    throw new CatalogOperationError(
      `${operation} failed${code === undefined ? "" : ` (MongoDB code ${code})`}.`,
    );
  }
}

export async function inspectTestCatalog(db: Db, signal: AbortSignal, maxTimeMS: number) {
  requireCatalogTestDatabase(db);
  const existing = await catalogOperation("listCollections", () =>
    db.listCollections({}, { nameOnly: true, signal }).toArray(),
  );
  const counts = await Promise.all(
    Object.values(catalogCollections).map(async (name) => [
      name,
      existing.some((entry) => entry.name === name && entry.type === "collection")
        ? await catalogOperation(`find ${name}`, () =>
            db.collection(name).countDocuments({}, { maxTimeMS }),
          )
        : null,
    ]),
  );
  return {
    database: db.databaseName,
    collections: existing.length,
    documents: Object.fromEntries(counts),
  };
}

function text(maxLength: number, nullable = false) {
  return { bsonType: nullable ? ["string", "null"] : "string", maxLength };
}
function shape(properties: Document, required = Object.keys(properties)) {
  return {
    bsonType: "object",
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  };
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

export async function initializeTestCatalog(
  db: Db,
  signal: AbortSignal,
  maxTimeMS: number,
  runId?: string,
  created?: Set<string>,
) {
  requireCatalogTestDatabase(db);
  const names = Object.values(runId === undefined ? catalogCollections : fixtureCollections(runId));
  // Atlas tiers can reject operator filters in listCollections. Exact names are matched locally.
  const existing = await catalogOperation("listCollections", () =>
    db.listCollections({}, { nameOnly: false, signal }).toArray(),
  );
  const plan = catalogSchema.map((schema, index) => ({ ...schema, name: names[index]! }));
  for (const { name, validator } of plan) {
    const current = existing.find((entry) => entry.name === name);
    if (
      current &&
      (current.type !== "collection" ||
        !isDeepStrictEqual(current.options?.validator, validator) ||
        (current.options?.validationLevel ?? "strict") !== "strict" ||
        (current.options?.validationAction ?? "error") !== "error")
    )
      throw new CatalogOperationError(`Existing catalog validation differs for ${name}.`);
  }
  for (const { name, validator, indexes } of plan) {
    signal.throwIfAborted();
    const options = { validator, validationLevel: "strict", validationAction: "error" } as const;
    if (!existing.some((entry) => entry.name === name)) {
      await catalogOperation(`createCollection ${name}`, () =>
        db.createCollection(name, { ...options, maxTimeMS }),
      );
      created?.add(name);
    }
    signal.throwIfAborted();
    await catalogOperation(`createIndex ${name}`, () =>
      db.collection(name).createIndexes(indexes, { maxTimeMS }),
    );
  }
}
