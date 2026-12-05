import type { Db, Document } from "mongodb";
import type { Schema, SchemaType } from "mongoose";
import { identityModels } from "../../auth/mongo-identity.schemas.js";
import { inquiryModels } from "../../inquiries/mongo-inquiry.schemas.js";
import { securityModels } from "../../security/mongo-security.schemas.js";
import { CATALOG_TEST_DATABASE } from "./settings.js";

type Field = { bsonType: string | string[]; enum?: unknown[] };
type Definition = {
  name: string;
  validator: Document;
  indexes: { keys: Record<string, number>; options: Record<string, unknown> }[];
};

function fieldType(path: SchemaType): string {
  switch (path.instance) {
    case "String": return "string";
    case "Number": return "number";
    case "Date": return "date";
    case "ObjectId": return "objectId";
    case "Mixed": return "object";
    default: throw new Error("Unsupported operational schema field");
  }
}

export function operationalDefinition(name: string, schema: Schema): Definition {
  const required = new Set(schema.requiredPaths());
  const properties: Record<string, Field> = {};
  schema.eachPath((pathName, path) => {
    if (pathName === "__v") return;
    const type = fieldType(path);
    const optional = !required.has(pathName) && pathName !== "_id";
    const field: Field = { bsonType: optional ? [type, "null"] : type };
    const allowed = (path as SchemaType & { enumValues?: unknown[] }).enumValues;
    if (allowed?.length) field.enum = optional ? [...new Set([...allowed, null])] : allowed;
    properties[pathName] = field;
  });
  return {
    name,
    validator: {
      $jsonSchema: {
        bsonType: "object",
        additionalProperties: false,
        required: ["_id", ...[...required].filter((key) => key !== "_id").sort()],
        properties,
      },
    },
    indexes: schema.indexes().map(([keys, options]) => ({
      keys: keys as Record<string, number>,
      options: { ...options },
    })),
  };
}

export const operationalSchemas = [...identityModels, ...securityModels, ...inquiryModels]
  .map(({ schema }) => operationalDefinition(String(schema.options.collection), schema));

export async function applyOperationalSchemas(db: Db, dryRun: boolean) {
  if (db.databaseName !== CATALOG_TEST_DATABASE) throw new Error("Test database required");
  const result = { database: db.databaseName, collectionsCreated: 0, indexesCreated: 0, verified: 0 };
  for (const definition of operationalSchemas) {
    const existing = await db.listCollections({ name: definition.name }).next();
    if (!existing) {
      if (dryRun) continue;
      await db.createCollection(definition.name, {
        validator: definition.validator,
        validationLevel: "strict",
        validationAction: "error",
      });
      result.collectionsCreated++;
    } else if (JSON.stringify((existing as { options?: { validator?: Document } }).options?.validator) !== JSON.stringify(definition.validator)) {
      throw new Error(`Existing collection schema differs: ${definition.name}`);
    }
    if (dryRun) continue;
    const collection = db.collection(definition.name);
    const indexes = await collection.listIndexes().toArray();
    for (const expected of definition.indexes) {
      const name = String(expected.options.name);
      const found = indexes.find((index) => index.name === name);
      if (found) {
        if (
          JSON.stringify(found.key) !== JSON.stringify(expected.keys) ||
          !!found.unique !== !!expected.options.unique ||
          JSON.stringify(found.partialFilterExpression ?? null) !==
            JSON.stringify(expected.options.partialFilterExpression ?? null)
        ) throw new Error(`Existing index differs: ${definition.name}.${name}`);
      } else {
        await collection.createIndex(expected.keys, expected.options);
        result.indexesCreated++;
      }
    }
    result.verified++;
  }
  return result;
}
