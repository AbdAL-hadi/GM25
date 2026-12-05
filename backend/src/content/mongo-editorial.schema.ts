import { isDeepStrictEqual } from "node:util";
import type { Db, Document, IndexDescription } from "mongodb";
import { catalogOperation, requireCatalogTestDatabase } from "../catalog/mongo-catalog.schema.js";
import { contentKinds } from "./content.entities.js";

export const editorialCollections = {
  documents: "content_documents",
  revisions: "content_revisions",
  media: "content_media",
  usage: "content_media_usage",
  events: "staff_editorial_events",
  coordination: "content_write_lock",
} as const;
export type EditorialCollections = Record<keyof typeof editorialCollections, string>;

export function editorialFixtureCollections(runId: string): EditorialCollections {
  if (!/^[a-f0-9]{32}$/.test(runId)) throw new Error("Invalid editorial fixture run identifier");
  return {
    documents: `${editorialCollections.documents}_it_${runId}`,
    revisions: `${editorialCollections.revisions}_it_${runId}`,
    media: `${editorialCollections.media}_it_${runId}`,
    usage: `${editorialCollections.usage}_it_${runId}`,
    events: `${editorialCollections.events}_it_${runId}`,
    coordination: `${editorialCollections.coordination}_it_${runId}`,
  };
}

const string = (maxLength: number, nullable = false) => ({
  bsonType: nullable ? ["string", "null"] : "string",
  maxLength,
});
const version = { bsonType: "int", minimum: 1 };
const flag = { bsonType: "bool" };
const date = { bsonType: "date" };
const uuid = string(36);
const nullableUuid = string(36, true);
const key = string(100);

function definition(fields: Document, indexes: IndexDescription[]) {
  return {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        additionalProperties: false,
        properties: { _id: { bsonType: "objectId" }, ...fields },
        required: Object.keys(fields),
      },
    },
    indexes,
  };
}

export const editorialSchema = {
  documents: definition(
    {
      key,
      kind: { enum: [...contentKinds] },
      id: string(64),
      slug: string(64),
      version,
      draftId: uuid,
      publishedId: nullableUuid,
      reviewId: nullableUuid,
      approvedBy: nullableUuid,
      approvalScope: { enum: ["development", "approved"] },
      archived: flag,
      updatedAt: date,
    },
    [
      { name: "content_key", key: { key: 1 }, unique: true },
      { name: "content_kind_id", key: { kind: 1, id: 1 }, unique: true },
      { name: "content_kind_slug", key: { kind: 1, slug: 1 }, unique: true },
      { name: "content_list", key: { kind: 1, updatedAt: -1, key: 1 } },
      { name: "content_public_list", key: { kind: 1, archived: 1, id: 1 } },
      { name: "content_published_revision", key: { publishedId: 1 } },
    ],
  ),
  revisions: definition(
    {
      id: uuid,
      documentKey: key,
      number: version,
      body: { bsonType: "object" },
      actorId: nullableUuid,
      createdAt: date,
    },
    [
      { name: "revision_id", key: { id: 1 }, unique: true },
      { name: "document_revision", key: { documentKey: 1, number: 1 }, unique: true },
    ],
  ),
  media: definition(
    {
      id: string(80),
      url: string(255),
      filename: string(80, true),
      source: { enum: ["original", "upload"] },
      altAr: string(300),
      altEn: string(300),
      version,
      archived: flag,
      createdAt: date,
    },
    [
      { name: "media_id", key: { id: 1 }, unique: true },
      { name: "media_url", key: { url: 1 }, unique: true },
      {
        name: "media_filename",
        key: { filename: 1 },
        unique: true,
        partialFilterExpression: { filename: { $type: "string" } },
      },
    ],
  ),
  usage: definition({ mediaId: string(80), revisionId: uuid, documentKey: key }, [
    { name: "media_revision", key: { mediaId: 1, revisionId: 1 }, unique: true },
    { name: "usage_revision", key: { revisionId: 1, mediaId: 1 } },
  ]),
  events: definition(
    {
      id: uuid,
      actorId: uuid,
      actorRole: string(24),
      requestId: nullableUuid,
      requestKey: uuid,
      fingerprint: { bsonType: "string", pattern: "^[0-9a-f]{64}$" },
      target: key,
      action: string(24),
      version,
      revisionId: nullableUuid,
      createdAt: date,
    },
    [
      { name: "event_id", key: { id: 1 }, unique: true },
      { name: "editorial_receipt", key: { actorId: 1, requestKey: 1 }, unique: true },
      { name: "editorial_target", key: { target: 1, createdAt: 1, id: 1 } },
    ],
  ),
  coordination: definition(
    { key: { enum: ["editorial"] }, epoch: { bsonType: ["int", "long"], minimum: 0 } },
    [{ name: "editorial_guard", key: { key: 1 }, unique: true }],
  ),
};

export function editorialPlan(runId?: string) {
  const names = runId === undefined ? editorialCollections : editorialFixtureCollections(runId);
  return (Object.keys(names) as (keyof EditorialCollections)[]).map((kind) => ({
    name: names[kind],
    ...editorialSchema[kind],
  }));
}

export async function initializeEditorial(
  db: Db,
  signal: AbortSignal,
  maxTimeMS: number,
  runId?: string,
  owned?: Set<string>,
) {
  requireCatalogTestDatabase(db);
  const existing = await catalogOperation("listCollections", () =>
    db.listCollections({}, { nameOnly: false, signal }).toArray(),
  );
  const plan = editorialPlan(runId);
  for (const { name, validator } of plan) {
    const current = existing.find((entry) => entry.name === name);
    if (
      current &&
      (current.type !== "collection" ||
        !isDeepStrictEqual(current.options?.validator, validator) ||
        (current.options?.validationAction ?? "error") !== "error" ||
        (current.options?.validationLevel ?? "strict") !== "strict")
    )
      throw new Error(`Existing editorial validator differs for ${name}`);
  }
  for (const { name, validator, indexes } of plan) {
    signal.throwIfAborted();
    if (!existing.some((entry) => entry.name === name)) {
      await catalogOperation(`createCollection ${name}`, () =>
        db.createCollection(name, {
          validator,
          validationAction: "error",
          validationLevel: "strict",
          maxTimeMS,
        }),
      );
      owned?.add(name);
    }
    await catalogOperation(`createIndexes ${name}`, () =>
      db.collection(name).createIndexes(indexes, { maxTimeMS }),
    );
  }
  const coordination =
    runId === undefined
      ? editorialCollections.coordination
      : editorialFixtureCollections(runId).coordination;
  await catalogOperation("initialize editorial coordination", () =>
    db
      .collection(coordination)
      .updateOne({ key: "editorial" }, { $setOnInsert: { epoch: 0 } }, { upsert: true }),
  );
}
