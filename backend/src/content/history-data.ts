import { createHash } from "node:crypto";
import { BSON, type Document } from "mongodb";
import { catalogDocuments, type CatalogTransfer } from "../catalog/catalog-transfer.js";
import type {
  CustomerInquiry,
  InquiryHistory,
  InquiryLine,
} from "../inquiries/inquiry.entities.js";
import type {
  ContentDocument,
  ContentMedia,
  ContentMediaUsage,
  ContentRevision,
  EditorialEvent,
} from "./content.entities.js";
import { mediaUrls } from "./content.validation.js";

export type InquiryReference = Pick<
  CustomerInquiry,
  | "id"
  | "status"
  | "revision"
  | "lang"
  | "createdAt"
  | "updatedAt"
  | "submittedAt"
  | "submittedRevision"
>;
export type InquiryLineReference = Pick<
  InquiryLine,
  "id" | "inquiryId" | "position" | "productId" | "packageId"
> & { mediaUrls: string[] };
export type PublicCase = {
  production: boolean;
  kind: "recipes" | "pages";
  query: Record<string, string>;
  id?: string;
  result: unknown;
};
export type HistorySnapshot = {
  version: 1;
  capturedAt: Date;
  documents: ContentDocument[];
  revisions: ContentRevision[];
  media: ContentMedia[];
  usage: ContentMediaUsage[];
  events: EditorialEvent[];
  inquiries: InquiryReference[];
  lines: InquiryLineReference[];
  inquiryHistory: InquiryHistory[];
  omittedInquiryRows: Record<string, number>;
  sourceGaps: string[];
  catalog: CatalogTransfer;
  publicCases: PublicCase[];
  files: {
    mediaId: string;
    state: "readable" | "missing" | "unreadable";
    sha256?: string;
    bytes?: number;
  }[];
};

export const historyKinds = [
  "documents",
  "revisions",
  "media",
  "usage",
  "events",
  "inquiries",
  "lines",
  "inquiryHistory",
  "products",
  "terms",
  "packages",
] as const;
export type HistoryKind = (typeof historyKinds)[number];
export type HistoryRows = Record<HistoryKind, Document[]>;

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, field]) => [key, stable(field)]),
    );
  return value;
}

export function historyHash(value: unknown): string {
  const serialized: unknown = JSON.parse(BSON.EJSON.stringify({ value }, { relaxed: false }));
  return createHash("sha256")
    .update(JSON.stringify(stable(serialized)))
    .digest("hex");
}

export function historyKey(kind: HistoryKind, row: Document): string {
  if (kind === "documents") return row.key;
  if (kind === "usage") return `${row.mediaId}:${row.revisionId}`;
  if (kind === "terms") return `${row.kind}:${row.id}`;
  return row.id;
}

export function historyRows(snapshot: HistorySnapshot): HistoryRows {
  const plain = (rows: object[]) => rows.map((row) => ({ ...row }));
  return {
    documents: plain(snapshot.documents),
    revisions: plain(snapshot.revisions),
    media: plain(snapshot.media),
    usage: plain(snapshot.usage),
    events: plain(snapshot.events),
    inquiries: plain(snapshot.inquiries),
    lines: plain(snapshot.lines),
    inquiryHistory: plain(snapshot.inquiryHistory),
    ...catalogDocuments(snapshot.catalog),
  };
}

export function historyManifest(rows: HistoryRows) {
  return Object.fromEntries(
    historyKinds.map((kind) => [
      kind,
      {
        count: rows[kind].length,
        sha256: historyHash(
          rows[kind]
            .map((row) => [historyKey(kind, row), row] as const)
            .sort(([a], [b]) => a.localeCompare(b)),
        ),
      },
    ]),
  );
}

export function snapshotMediaPaths(value: unknown): string[] {
  const found = new Set<string>();
  function visit(entry: unknown) {
    if (typeof entry === "string") {
      for (const match of entry.matchAll(
        /\/(?:api\/v1\/media\/[a-f0-9-]{36}\.webp|assets\/[A-Za-z0-9/_.-]+)/g,
      ))
        found.add(match[0]);
    } else if (entry && typeof entry === "object") Object.values(entry).forEach(visit);
  }
  visit(value);
  return [...found].sort();
}

export function relationshipIssues(rows: HistoryRows): string[] {
  const issues: string[] = [];
  const maps = Object.fromEntries(
    historyKinds.map((kind) => [
      kind,
      new Map(rows[kind].map((row) => [historyKey(kind, row), row])),
    ]),
  ) as Record<HistoryKind, Map<string, Document>>;
  for (const kind of historyKinds)
    if (maps[kind].size !== rows[kind].length) issues.push(`duplicate ${kind} identities`);
  const mediaByUrl = new Map(rows.media.map((row) => [row.url, row]));
  const revisionNumbers = new Set<string>();
  const slugs = new Set<string>();
  const filenames = new Set<string>();
  const receiptKeys = new Set<string>();
  const positions = new Set<string>();
  const unique = (set: Set<string>, value: string, label: string) => {
    if (set.has(value)) issues.push(`duplicate ${label} ${value}`);
    set.add(value);
  };

  for (const doc of rows.documents) {
    unique(slugs, `${doc.kind}:${doc.slug}`, "content slug");
    if (doc.key !== `${doc.kind}:${doc.id}`) issues.push(`incorrect document identity ${doc.key}`);
    for (const pointer of ["draftId", "publishedId", "reviewId"]) {
      const target = doc[pointer];
      if (target === null && pointer !== "draftId") continue;
      if (maps.revisions.get(target)?.documentKey !== doc.key)
        issues.push(`invalid ${pointer} on ${doc.key}`);
    }
    if (doc.reviewId !== null && doc.reviewId !== doc.draftId)
      issues.push(`review does not reference the current draft ${doc.key}`);
    if (!(doc.updatedAt instanceof Date) || !Number.isInteger(doc.version) || doc.version < 1)
      issues.push(`invalid content date or version ${doc.key}`);
  }
  for (const media of rows.media) {
    if (!(media.createdAt instanceof Date)) issues.push(`invalid media date ${media.id}`);
    if (media.filename !== null) unique(filenames, media.filename, "media filename");
  }
  if (mediaByUrl.size !== rows.media.length) issues.push("duplicate media URL");
  for (const revision of rows.revisions) {
    const doc = maps.documents.get(revision.documentKey);
    unique(revisionNumbers, `${revision.documentKey}:${revision.number}`, "revision number");
    if (
      !doc ||
      !Number.isInteger(revision.number) ||
      revision.number < 1 ||
      revision.number > doc.version ||
      !(revision.createdAt instanceof Date) ||
      !revision.body ||
      revision.body.id !== doc.id ||
      revision.body.slug !== doc.slug
    )
      issues.push(`invalid revision identity, order, date or owner ${revision.id}`);
    const body = revision.body ?? {};
    for (const url of mediaUrls(body)) {
      const media = mediaByUrl.get(url);
      if (
        !media ||
        maps.usage.get(`${media.id}:${revision.id}`)?.documentKey !== revision.documentKey
      )
        issues.push(`missing media metadata or usage on revision ${revision.id}`);
    }
    for (const productId of [...(body.productIds ?? []), ...(body.featuredProductIds ?? [])])
      if (!maps.products.has(productId))
        issues.push(`missing catalog product on revision ${revision.id}`);
    if (doc?.kind === "products") {
      for (const [kind, termId] of [
        ["brand", body.brandKey],
        ["category", body.categoryKey],
        ...[...(body.useKeys ?? []), ...(body.displayUseKeys ?? [])].map((id) => ["usage", id]),
      ] as [string, string][])
        if (!maps.terms.has(`${kind}:${termId}`))
          issues.push(`missing catalog term on revision ${revision.id}`);
    }
  }
  const byDocument = new Map<string, Document[]>();
  for (const revision of rows.revisions) {
    const revisions = byDocument.get(revision.documentKey) ?? [];
    revisions.push(revision);
    byDocument.set(revision.documentKey, revisions);
  }
  for (const [documentKey, revisions] of byDocument) {
    revisions.sort((left, right) => left.number - right.number);
    if (
      revisions.some((item, index) => index > 0 && item.createdAt < revisions[index - 1]?.createdAt)
    )
      issues.push(`revision numbers and dates disagree on ${documentKey}`);
    if (revisions.at(-1)?.id !== maps.documents.get(documentKey)?.draftId)
      issues.push(`draft is not the latest retained revision on ${documentKey}`);
  }
  for (const usage of rows.usage) {
    const revision = maps.revisions.get(usage.revisionId);
    const media = maps.media.get(usage.mediaId);
    if (
      !media ||
      !revision ||
      revision.documentKey !== usage.documentKey ||
      !mediaUrls(revision.body).includes(media.url)
    )
      issues.push(`invalid usage ${usage.mediaId}:${usage.revisionId}`);
  }
  for (const event of rows.events) {
    unique(receiptKeys, `${event.actorId}:${event.requestKey}`, "receipt key");
    if (!(event.createdAt instanceof Date) || !/^[a-f0-9]{64}$/.test(event.fingerprint))
      issues.push(`invalid receipt ${event.id}`);
    if (event.target === "media:upload") {
      // The upload receipt remains after a later deletion. The matching delete audit is durable evidence.
      if (
        !maps.media.has(event.revisionId) &&
        !rows.events.some(
          (other) => other.target === `media:${event.revisionId}` && other.action === "delete",
        )
      )
        issues.push(`unresolved upload receipt ${event.id}`);
    } else if (
      !event.target.startsWith("media:") &&
      (!maps.documents.has(event.target) ||
        (event.revisionId !== null &&
          maps.revisions.get(event.revisionId)?.documentKey !== event.target))
    ) {
      issues.push(`invalid editorial receipt target or revision ${event.id}`);
    }
  }
  for (const line of rows.lines) {
    unique(positions, `${line.inquiryId}:${line.position}`, "inquiry line position");
    const pack = line.packageId === null ? null : maps.packages.get(line.packageId);
    if (
      !maps.inquiries.has(line.inquiryId) ||
      !maps.products.has(line.productId) ||
      (line.packageId !== null && pack?.productId !== line.productId)
    )
      issues.push(`invalid inquiry/product/package reference ${line.id}`);
    for (const url of line.mediaUrls)
      if (!mediaByUrl.has(url)) issues.push(`missing media on inquiry line ${line.id}`);
  }
  for (const item of rows.inquiryHistory)
    if (!maps.inquiries.has(item.inquiryId) || !(item.occurredAt instanceof Date))
      issues.push(`invalid inquiry history ${item.id}`);
  return [...new Set(issues)].sort();
}
