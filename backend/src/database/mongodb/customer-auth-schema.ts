import { isDeepStrictEqual } from "node:util";
import type { Db, Document } from "mongodb";
import { ConfigurationError } from "../../config/environment.js";
import { identityModels } from "../../auth/mongo-identity.schemas.js";
import { operationalRateLimitSchema } from "../../security/mongo-security.schemas.js";
import { operationalDefinition } from "./operational-schema.js";

/** Explicit customer-only schema; staff, inquiry and editorial schemas stay outside this gate. */
export const customerAuthDefinitions = [
  ...identityModels,
  { name: "OperationalRateLimit", schema: operationalRateLimitSchema },
].map(({ schema }) => operationalDefinition(String(schema.options.collection), schema));

export const customerAuthCollectionNames = customerAuthDefinitions.map((item) => item.name);

export async function customerAuthSchemaState(db: Db) {
  const metadata = await db.listCollections({}, { nameOnly: false }).toArray();
  const present = new Map(metadata.map((item) => [item.name, item]));
  const missingCollections: string[] = [];
  const missingIndexes: string[] = [];
  for (const definition of customerAuthDefinitions) {
    const current = present.get(definition.name);
    if (!current) {
      missingCollections.push(definition.name);
      missingIndexes.push(...definition.indexes.map((item) =>
        `${definition.name}.${String(item.options.name)}`));
      continue;
    }
    if (current.type !== "collection" ||
      !isDeepStrictEqual(current.options?.validator, definition.validator) ||
      (current.options?.validationLevel ?? "strict") !== "strict" ||
      (current.options?.validationAction ?? "error") !== "error")
      throw new ConfigurationError(`Customer collection validator differs: ${definition.name}`);
    const indexes = await db.collection(definition.name).listIndexes().toArray();
    for (const item of definition.indexes) {
      const name = String(item.options.name);
      const existing = indexes.find((index) => index.name === name);
      if (!existing) missingIndexes.push(`${definition.name}.${name}`);
      else if (!isDeepStrictEqual(existing.key, item.keys) ||
        !!existing.unique !== !!item.options.unique ||
        !isDeepStrictEqual(existing.partialFilterExpression ?? null,
          item.options.partialFilterExpression ?? null))
        throw new ConfigurationError(`Customer index differs: ${definition.name}.${name}`);
    }
  }
  return { missingCollections, missingIndexes,
    collectionCount: customerAuthDefinitions.length,
    indexCount: customerAuthDefinitions.reduce((count, item) => count + item.indexes.length, 0) };
}

export async function requireCustomerAuthSchema(db: Db) {
  const state = await customerAuthSchemaState(db);
  if (state.missingCollections.length || state.missingIndexes.length)
    throw new ConfigurationError("Customer authentication collections or indexes are incomplete");
}

export async function applyCustomerAuthTestSchema(db: Db) {
  if (db.databaseName !== "GM25_test")
    throw new ConfigurationError("Customer schema application requires GM25_test");
  const before = await customerAuthSchemaState(db);
  for (const definition of customerAuthDefinitions) {
    if (before.missingCollections.includes(definition.name))
      await db.createCollection(definition.name, { validator: definition.validator as Document,
        validationLevel: "strict", validationAction: "error" });
    for (const index of definition.indexes)
      await db.collection(definition.name).createIndex(index.keys, index.options);
  }
  await requireCustomerAuthSchema(db);
  return { collectionsCreated: before.missingCollections.length,
    indexesCreated: before.missingIndexes.length };
}
