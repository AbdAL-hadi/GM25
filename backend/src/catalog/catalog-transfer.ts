import { isDeepStrictEqual } from "node:util";
import { Decimal128, type Db, type Document, type MongoClient } from "mongodb";
import type { CatalogSnapshot } from "./catalog-reader.js";
import type { CatalogProduct } from "./catalog.entities.js";
import type { MongoCatalogProduct } from "./mongo-catalog.reader.js";
import {
  catalogCollections,
  CatalogOperationError,
  catalogOperation,
  catalogSchema,
  requireCatalogTestDatabase,
} from "./mongo-catalog.schema.js";

export type CatalogTransfer = {
  version: 1;
  capturedAt: string;
  source: CatalogSnapshot & { rows: CatalogProduct[] };
  published: Record<"development" | "production", CatalogSnapshot>;
};

type Kind = keyof typeof catalogCollections;
type CatalogDocuments = Record<Kind, Document[]>;
const kinds = Object.keys(catalogCollections) as Kind[];

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalid(issues: string[]): never {
  throw new CatalogOperationError(`Catalog snapshot is inconsistent: ${issues.join("; ")}.`);
}

// Use the same validator definitions locally for dry-run and on MongoDB for storage.
function matches(value: unknown, rule: Document): boolean {
  if (rule.enum && !rule.enum.includes(value)) return false;
  const types = ([] as string[]).concat(rule.bsonType ?? []);
  const type =
    value === null
      ? "null"
      : Array.isArray(value)
        ? "array"
        : value instanceof Decimal128
          ? "decimal"
          : typeof value === "boolean"
            ? "bool"
            : typeof value === "number" &&
                Number.isInteger(value) &&
                value >= -2147483648 &&
                value <= 2147483647
              ? "int"
              : typeof value;
  if (types.length && !types.includes(type)) return false;
  if (
    typeof value === "string" &&
    rule.maxLength !== undefined &&
    [...value].length > rule.maxLength
  )
    return false;
  if (Array.isArray(value) && rule.items) return value.every((item) => matches(item, rule.items));
  if (rule.properties && record(value)) {
    if (rule.required?.some((key: string) => !Object.hasOwn(value, key))) return false;
    return Object.entries(value).every(([key, child]) =>
      Object.hasOwn(rule.properties, key)
        ? matches(child, rule.properties[key])
        : rule.additionalProperties !== false,
    );
  }
  return true;
}

function checkRowGroup(group: unknown): group is CatalogSnapshot {
  return (
    record(group) &&
    ["rows", "translations", "terms", "packages"].every(
      (key) => Array.isArray(group[key]) && (group[key] as unknown[]).every(record),
    )
  );
}

export function parseCatalogTransfer(value: unknown): CatalogTransfer {
  if (
    !record(value) ||
    value.version !== 1 ||
    typeof value.capturedAt !== "string" ||
    !Number.isFinite(Date.parse(value.capturedAt)) ||
    !checkRowGroup(value.source) ||
    !record(value.published) ||
    !checkRowGroup(value.published.development) ||
    !checkRowGroup(value.published.production)
  )
    invalid(["invalid snapshot envelope"]);
  return value as CatalogTransfer;
}

function identifier(value: unknown): boolean {
  return typeof value === "string" && value.trim() === value && value.length > 0;
}

function unique(values: string[], label: string, issues: string[]) {
  if (new Set(values).size !== values.length) issues.push(`duplicate ${label}`);
}

export function catalogDocuments(snapshot: CatalogTransfer): CatalogDocuments {
  const { rows, translations, terms, packages } = snapshot.source;
  const issues: string[] = [];
  const translated = new Map<string, MongoCatalogProduct["translations"]>();
  const productIds = new Set(rows.map(({ id }) => id));
  const termKeys = new Set(terms.map(({ kind, id }) => `${kind}:${id}`));
  unique(
    rows.map(({ id }) => id),
    "product IDs",
    issues,
  );
  unique(
    rows.map(({ slug }) => slug),
    "product slugs",
    issues,
  );
  unique(
    terms.map(({ kind, id }) => `${kind}:${id}`),
    "term keys",
    issues,
  );
  unique(
    packages.map(({ id }) => id),
    "package IDs",
    issues,
  );

  for (const [i, { productId, locale, published, fields }] of translations.entries()) {
    if (!productIds.has(productId) || (locale !== "ar" && locale !== "en")) {
      issues.push(`translation row ${i + 1} has an invalid product or locale`);
      continue;
    }
    const locales = translated.get(productId) ?? {};
    if (locales[locale]) issues.push(`translation row ${i + 1} repeats a product/locale`);
    locales[locale] = { published, fields };
    translated.set(productId, locales);
  }

  const documents: CatalogDocuments = {
    products: rows.map((row, i) => {
      if (
        !identifier(row.id) ||
        !identifier(row.slug) ||
        !termKeys.has(`brand:${row.brandKey}`) ||
        !termKeys.has(`category:${row.categoryKey}`) ||
        !Array.isArray(row.useKeys) ||
        !Array.isArray(row.displayUseKeys) ||
        [...row.useKeys, ...row.displayUseKeys].some((key) => !termKeys.has(`usage:${key}`))
      )
        issues.push(`product row ${i + 1} has an invalid ID, slug, or term reference`);
      return { ...row, translations: translated.get(row.id) ?? {} };
    }),
    terms: terms.map((term, i) => {
      if (!identifier(term.id)) issues.push(`term row ${i + 1} has an invalid ID`);
      return { ...term };
    }),
    packages: packages.map((pack, i) => {
      if (!productIds.has(pack.productId) || !identifier(pack.id) || !identifier(pack.sizeKey))
        issues.push(`package row ${i + 1} has an invalid ID or product reference`);
      let amount: Decimal128 | null = null;
      if (pack.amount !== null) {
        if (typeof pack.amount !== "string" || !/^-?\d{1,7}(?:\.\d{1,3})?$/.test(pack.amount))
          issues.push(`package row ${i + 1} has an invalid DECIMAL(10,3) amount`);
        else amount = Decimal128.fromString(pack.amount);
      }
      return { ...pack, amount };
    }),
  };
  for (const kind of kinds) {
    const rule = catalogSchema.find(({ name }) => name === catalogCollections[kind])!.validator
      .$jsonSchema;
    documents[kind].forEach((doc, i) => {
      if (!matches(doc, rule)) issues.push(`${kind} row ${i + 1} violates the MongoDB validator`);
    });
  }
  if (issues.length) invalid(issues);
  return documents;
}

function keyOf(kind: Kind, document: Document): string {
  return kind === "terms" ? `${document.kind}:${document.id}` : document.id;
}

export async function transferToMongo(
  db: Db,
  client: MongoClient,
  documents: CatalogDocuments,
  apply: boolean,
  signal: AbortSignal,
  maxTimeMS: number,
) {
  requireCatalogTestDatabase(db);
  const present = await catalogOperation("listCollections", () =>
    db.listCollections({}, { nameOnly: true, signal }).toArray(),
  );
  const presentNames = new Set(
    present.filter(({ type }) => type === "collection").map(({ name }) => name),
  );
  const missingCollections = Object.values(catalogCollections).filter(
    (name) => !presentNames.has(name),
  );
  if (apply && missingCollections.length)
    throw new CatalogOperationError("Run catalog --apply-test before importing.");

  return catalogOperation(
    "catalog transaction (find, insert and commitTransaction on GM25_test)",
    () =>
      client.withSession((session) =>
        session.withTransaction(
          async () => {
            const counts = {} as Record<
              Kind,
              {
                source: number;
                unchanged: number;
                planned: number;
                inserted: number;
                targetOnly: number;
              }
            >;
            const conflicts: { collection: string; key: string; reason: string }[] = [];
            const pending = {} as CatalogDocuments;
            for (const kind of kinds) {
              const name = catalogCollections[kind];
              const existing = presentNames.has(name)
                ? await db
                    .collection(name)
                    .find({}, { session, signal, maxTimeMS, projection: { _id: 0 } })
                    .toArray()
                : [];
              const byKey = new Map(existing.map((doc) => [keyOf(kind, doc), doc]));
              const slugs = new Map(
                kind === "products" ? existing.map((doc) => [doc.slug, doc.id]) : [],
              );
              const inputs = documents[kind];
              const sourceKeys = new Set(inputs.map((doc) => keyOf(kind, doc)));
              const batch: Document[] = [];
              let unchanged = 0;
              for (const doc of inputs) {
                const key = keyOf(kind, doc);
                const previous = byKey.get(key);
                if (previous && isDeepStrictEqual(doc, previous)) unchanged++;
                else if (previous)
                  conflicts.push({
                    collection: name,
                    key,
                    reason: "different document at the same key",
                  });
                else if (kind === "products" && slugs.has(doc.slug))
                  conflicts.push({
                    collection: name,
                    key,
                    reason: "slug belongs to another document",
                  });
                else batch.push(doc);
              }
              pending[kind] = batch;
              counts[kind] = {
                source: inputs.length,
                unchanged,
                planned: batch.length,
                inserted: 0,
                targetOnly: existing.filter((doc) => !sourceKeys.has(keyOf(kind, doc))).length,
              };
            }
            if (apply && !conflicts.length)
              for (const kind of kinds) {
                signal.throwIfAborted();
                const batch = pending[kind];
                if (batch.length) {
                  const result = await db
                    .collection(catalogCollections[kind])
                    .insertMany(batch, { session, forceServerObjectId: true });
                  counts[kind].inserted = result.insertedCount;
                }
              }
            return { mode: apply ? "apply" : "dry-run", missingCollections, conflicts, counts };
          },
          {
            readConcern: { level: "snapshot" },
            writeConcern: { w: "majority" },
            maxCommitTimeMS: maxTimeMS,
          },
        ),
      ),
  );
}
