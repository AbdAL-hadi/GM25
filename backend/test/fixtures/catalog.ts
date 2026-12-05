import assert from "node:assert/strict";
import { Decimal128, ObjectId, type MongoClient } from "mongodb";
import { FindOperator, type DataSource } from "typeorm";
import { type CatalogSnapshot } from "../../src/catalog/catalog-reader.js";
import {
  CatalogPackage,
  CatalogProduct,
  CatalogTerm,
  CatalogTranslation,
} from "../../src/catalog/catalog.entities.js";
import { MySqlCatalogReader } from "../../src/catalog/mysql-catalog.reader.js";
import { catalogCollections } from "../../src/catalog/mongo-catalog.schema.js";
import type {
  MongoCatalogProduct,
  MongoCatalogPackage,
} from "../../src/catalog/mongo-catalog.reader.js";
import type { DatabaseService } from "../../src/database/database.service.js";
import type { Environment } from "../../src/config/environment.js";

function product(id: string, fields: Partial<CatalogSnapshot["rows"][number]> = {}) {
  return {
    id,
    slug: id,
    categoryKey: "spreads",
    brandKey: "brand",
    useKeys: ["cooking", "hidden-usage"],
    displayUseKeys: ["baking"],
    referenceOrder: 2,
    featuredOrder: null,
    published: true,
    approvalScope: "approved",
    image: null,
    imagePublished: false,
    ...fields,
  } as const satisfies CatalogSnapshot["rows"][number];
}
function translation(
  productId: string,
  locale: "ar" | "en",
  name: string,
  published = true,
): CatalogTranslation {
  return {
    productId,
    locale,
    published,
    fields: {
      name: { value: name, published: true },
      description: {
        value: locale === "ar" ? "وصف المنتج" : "Product description",
        published: true,
      },
      ingredients: { value: "internal ingredient", published: false },
      aliases: {
        value: locale === "en" && productId === "cocoa" ? ["Choco"] : [],
        published: true,
      },
    },
  };
}
function pack(id: string, fields: Partial<CatalogPackage> = {}): CatalogPackage {
  return {
    id,
    productId: "cocoa",
    position: 1,
    sizeKey: "500-g",
    amount: "0.500",
    unit: "kg",
    sizeAr: "٥٠٠ غرام",
    sizeEn: "500 g",
    packagingAr: "علبة",
    packagingEn: "Tub",
    published: true,
    packagingPublished: true,
    ...fields,
  };
}
export const catalogFixture: CatalogSnapshot = {
  rows: [
    product("almond", { featuredOrder: 2 }),
    product("cocoa", {
      slug: "cocoa-special",
      referenceOrder: 1,
      featuredOrder: 1,
      image: "/assets/test/cocoa.webp",
      imagePublished: true,
    }),
    product("beta", { featuredOrder: 3, image: "/assets/../private.webp", imagePublished: true }),
    product("dev-date", { referenceOrder: 3, approvalScope: "development" }),
    product("hidden", { published: false }),
    product("orphan", { brandKey: "hidden-brand" }),
  ],
  translations: [
    translation("cocoa", "ar", "ألكاكاو"),
    translation("cocoa", "en", "Cocoa"),
    translation("almond", "ar", "لوز"),
    translation("almond", "en", "Unpublished Almond", false),
    translation("beta", "ar", "تمر"),
    translation("beta", "en", "Beta Dates"),
    translation("dev-date", "ar", "تمر تطوير"),
    translation("dev-date", "en", "Development Date"),
  ],
  terms: [
    { kind: "category", id: "spreads", ar: "دهونات", en: "Spreads", published: true },
    { kind: "brand", id: "brand", ar: "العلامة", en: "Brand", published: true },
    { kind: "brand", id: "hidden-brand", ar: "مخفي", en: "Hidden", published: false },
    { kind: "usage", id: "baking", ar: "الخبز", en: "Baking", published: true },
    { kind: "usage", id: "cooking", ar: "الطبخ", en: "Cooking", published: true },
    { kind: "usage", id: "hidden-usage", ar: "مخفي", en: "Hidden", published: false },
  ],
  packages: [
    pack("cocoa-500g"),
    pack("cocoa-100g", {
      position: 2,
      sizeKey: "100-g",
      sizeAr: "١٠٠ غرام",
      sizeEn: "100 g",
      amount: "100.000",
      unit: "g",
      packagingPublished: false,
    }),
    pack("cocoa-unknown", {
      position: 3,
      sizeKey: "unknown",
      sizeAr: "متنوع",
      sizeEn: "Varies",
      amount: null,
      unit: null,
    }),
    pack("cocoa-hidden", { position: 4, sizeKey: "hidden-size", published: false }),
  ],
};

export function mongoCatalogFixture() {
  return {
    [catalogCollections.products]: catalogFixture.rows.map(
      (row) =>
        ({
          _id: new ObjectId(),
          ...row,
          privateNotes: "private fixture note",
          translations: Object.fromEntries(
            catalogFixture.translations
              .filter((t) => t.productId === row.id)
              .map(({ locale, published, fields }) => [locale, { published, fields }]),
          ),
        }) satisfies MongoCatalogProduct & { _id: ObjectId; privateNotes: string },
    ),
    [catalogCollections.terms]: catalogFixture.terms.map((term) => ({
      _id: new ObjectId(),
      ...term,
    })),
    [catalogCollections.packages]: catalogFixture.packages.map(
      (row) =>
        ({
          _id: new ObjectId(),
          ...row,
          amount: row.amount === null ? null : Decimal128.fromString(row.amount),
        }) satisfies MongoCatalogPackage & { _id: ObjectId },
    ),
  };
}

type Row = Record<string, unknown>;
function sortedRows(
  rows: readonly Row[],
  filter: Record<string, unknown>,
  order?: Record<string, unknown>,
) {
  const matching = rows.filter((row) =>
    Object.entries(filter).every(([key, condition]) => {
      if (condition instanceof FindOperator) return condition.value.includes(row[key]);
      if (condition && typeof condition === "object" && "$in" in condition)
        return (condition.$in as unknown[]).includes(row[key]);
      return row[key] === condition;
    }),
  );
  return matching.sort((a, b) => {
    for (const key of Object.keys(order ?? {})) {
      const left = a[key] as string | number,
        right = b[key] as string | number;
      if (left < right) return -1;
      if (left > right) return 1;
    }
    return 0;
  });
}

export function mysqlFixtureReader(nodeEnv: Environment["nodeEnv"]) {
  const tables = new Map<unknown, readonly Row[]>([
    [CatalogProduct, catalogFixture.rows],
    [CatalogTerm, catalogFixture.terms.map((term) => ({ ...term }))],
    [CatalogPackage, catalogFixture.packages.map((pack) => ({ ...pack }))],
    [CatalogTranslation, catalogFixture.translations.map((translation) => ({ ...translation }))],
  ]);
  const source = {
    transaction: async (isolation: string, read: (manager: unknown) => unknown) => {
      assert.equal(isolation, "REPEATABLE READ");
      return read({
        find: async (entity: unknown, options: { where: Row; order?: Row }) => {
          const rows = tables.get(entity);
          assert.ok(rows);
          return sortedRows(rows, options.where, options.order);
        },
      });
    },
  } as unknown as DataSource;
  return new MySqlCatalogReader(
    source,
    { isReady: async () => true } as DatabaseService,
    { nodeEnv } as Environment,
  );
}

export function mongoFixtureClient({ initialized = true } = {}) {
  const tables = new Map<string, readonly Row[]>(Object.entries(mongoCatalogFixture()));
  const session = {};
  return {
    connect: async () => {},
    withSession: async (options: { snapshot: boolean }, read: (value: unknown) => unknown) => {
      assert.equal(options.snapshot, true);
      return read(session);
    },
    db: (name: string) => {
      assert.equal(name, "GM25_test");
      return {
        listCollections: (_filter: Row, options: { signal: AbortSignal }) => {
          assert.ok(options.signal instanceof AbortSignal);
          return {
            toArray: async () =>
              initialized ? [...tables.keys()].map((name) => ({ name, type: "collection" })) : [],
          };
        },
        collection: (collection: string) => ({
          find: (
            filter: Row,
            options: {
              session: unknown;
              signal: AbortSignal;
              maxTimeMS: number;
              projection: Row;
              sort?: Row;
            },
          ) => {
            assert.equal(options.session, session);
            assert.ok(options.signal instanceof AbortSignal);
            assert.equal(options.maxTimeMS, 8000);
            const rows = tables.get(collection);
            assert.ok(rows);
            return {
              toArray: async () =>
                sortedRows(rows, filter, options.sort).map((row) =>
                  Object.fromEntries(
                    Object.entries(row).filter(([key]) => options.projection[key] !== 0),
                  ),
                ),
            };
          },
        }),
      };
    },
    close: async () => {},
  } as unknown as MongoClient;
}
