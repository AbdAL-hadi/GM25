import "reflect-metadata";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { HttpException } from "@nestjs/common";
import { DataSource, type EntityManager } from "typeorm";
import {
  CatalogPackage,
  CatalogProduct,
  CatalogTerm,
  CatalogTranslation,
} from "../catalog/catalog.entities.js";
import { readPublishedMySqlCatalog } from "../catalog/mysql-catalog.reader.js";
import { loadEnvironment } from "../config/environment.js";
import { databaseOptions } from "../database/options.js";
import { CustomerInquiry, InquiryHistory, InquiryLine } from "../inquiries/inquiry.entities.js";
import {
  ContentDocument,
  ContentMedia,
  ContentMediaUsage,
  ContentRevision,
  EditorialEvent,
} from "./content.entities.js";
import { mysqlEditorialUnit } from "./editorial-storage.js";
import { publicEditorialDocs } from "./editorial-workflow.js";
import { LocalMediaStorage } from "./media.service.js";
import { snapshotMediaPaths, type HistorySnapshot, type PublicCase } from "./history-data.js";

export async function publicOutcome(work: () => Promise<unknown>) {
  try {
    return { value: await work() };
  } catch (error) {
    if (error instanceof HttpException)
      return { status: error.getStatus(), error: error.getResponse() };
    throw error;
  }
}

async function editorialCases(
  manager: EntityManager,
  documents: ContentDocument[],
  revisions: ContentRevision[],
) {
  const unit = mysqlEditorialUnit(manager);
  const cases: PublicCase[] = [];
  for (const production of [false, true])
    for (const lang of ["ar", "en"]) {
      const add = async (kind: PublicCase["kind"], query: PublicCase["query"], id?: string) => {
        const result = await publicOutcome(() =>
          publicEditorialDocs((work) => work(unit), production, kind, query, id),
        );
        cases.push({ production, kind, query, ...(id === undefined ? {} : { id }), result });
      };
      const queries: Record<string, string>[] = [
        { lang },
        { lang, page: "2", pageSize: "1" },
        { lang, page: "999", pageSize: "1" },
        { lang, category: "sweets-baking" },
        { lang, category: "invalid" },
        { lang, status: "draft" },
      ];
      for (const query of queries) await add("recipes", query);
      for (const doc of documents)
        if (doc.kind === "pages" || doc.kind === "recipes") {
          await add(doc.kind, { lang }, doc.id);
          if (doc.slug !== doc.id) await add(doc.kind, { lang }, doc.slug);
        }
      await add("recipes", { lang }, "voic-history-missing-recipe");
      await add("pages", { lang }, "voic-history-missing-page");
      const recipe = documents.find((doc) => doc.kind === "recipes" && doc.publishedId);
      const body = revisions.find((revision) => revision.id === recipe?.publishedId)?.body;
      const q = String(body?.[lang === "ar" ? "titleAr" : "titleEn"] ?? "")
        .trim()
        .split(/\s+/)[0];
      if (q) await add("recipes", { lang, q });
      if (body?.productIds?.[0]) await add("recipes", { lang, productId: body.productIds[0] });
    }
  return cases;
}

async function scanFiles(media: ContentMedia[]): Promise<HistorySnapshot["files"]> {
  const uploadRoot = new LocalMediaStorage().root();
  const originalsRoot = path.resolve("../frontend/public/assets");
  const files: HistorySnapshot["files"] = [];
  for (const entry of media) {
    const original = entry.source === "original";
    const root = original ? originalsRoot : uploadRoot;
    const relative =
      original && /^\/assets\/[A-Za-z0-9/_.-]+$/.test(entry.url) && !entry.url.includes("..")
        ? entry.url.slice("/assets/".length)
        : !original && entry.filename && /^[a-f0-9-]{36}\.webp$/.test(entry.filename)
          ? entry.filename
          : null;
    if (!relative) {
      files.push({ mediaId: entry.id, state: "unreadable" });
      continue;
    }
    const file = path.join(root, relative);
    try {
      if ((await realpath(file)) !== file || !(await lstat(file)).isFile()) {
        files.push({ mediaId: entry.id, state: "unreadable" });
        continue;
      }
      const sha256 = createHash("sha256");
      let bytes = 0;
      for await (const chunk of createReadStream(file)) {
        const buffer = chunk as Buffer;
        bytes += buffer.length;
        sha256.update(buffer);
      }
      files.push(
        bytes
          ? { mediaId: entry.id, state: "readable", sha256: sha256.digest("hex"), bytes }
          : { mediaId: entry.id, state: "unreadable" },
      );
    } catch (error) {
      files.push({
        mediaId: entry.id,
        state: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable",
      });
    }
  }
  return files;
}

export async function captureEditorialHistory(): Promise<HistorySnapshot> {
  const source = new DataSource(databaseOptions(loadEnvironment()));
  try {
    await source.initialize();
    const runner = source.createQueryRunner();
    let snapshot: Omit<HistorySnapshot, "files">;
    try {
      await runner.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
      await runner.query("START TRANSACTION WITH CONSISTENT SNAPSHOT");
      const m = runner.manager;
      const capturedAt = new Date();
      const documents = await m.find(ContentDocument, { order: { key: "ASC" } });
      const revisions = await m.find(ContentRevision, {
        order: { documentKey: "ASC", number: "ASC" },
      });
      const media = await m.find(ContentMedia, { order: { id: "ASC" } });
      const usage = await m.find(ContentMediaUsage, {
        order: { mediaId: "ASC", revisionId: "ASC" },
      });
      const sourceGaps: string[] = [];
      const requestIdColumn = await m.query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='staff_editorial_events' AND COLUMN_NAME='requestId'`);
      if (!requestIdColumn.length)
        sourceGaps.push("staff_editorial_events.requestId is absent from the source schema");
      const eventCount = await m.count(EditorialEvent);
      if (eventCount && !requestIdColumn.length)
        throw new Error(
          "Cannot migrate nonempty editorial receipts without mapping the missing requestId column",
        );
      const events = eventCount
        ? await m.find(EditorialEvent, { order: { createdAt: "ASC", id: "ASC" } })
        : [];
      const sourceInquiries = await m.find(CustomerInquiry, {
        select: {
          id: true,
          status: true,
          revision: true,
          lang: true,
          createdAt: true,
          updatedAt: true,
          submittedAt: true,
          submittedRevision: true,
        },
        order: { id: "ASC" },
      });
      // TypeORM instances can carry unselected class fields with undefined values.
      const inquiries = sourceInquiries.map(
        ({ id, status, revision, lang, createdAt, updatedAt, submittedAt, submittedRevision }) => ({
          id,
          status,
          revision,
          lang,
          createdAt,
          updatedAt,
          submittedAt,
          submittedRevision,
        }),
      );
      const sourceLines = await m.find(InquiryLine, {
        select: {
          id: true,
          inquiryId: true,
          position: true,
          productId: true,
          packageId: true,
          snapshot: true,
        },
        order: { inquiryId: "ASC", position: "ASC" },
      });
      const lines = sourceLines.map(
        ({ id, inquiryId, position, productId, packageId, snapshot }) => ({
          id,
          inquiryId,
          position,
          productId,
          packageId,
          mediaUrls: snapshotMediaPaths(snapshot),
        }),
      );
      const inquiryHistory = await m.find(InquiryHistory, {
        order: { inquiryId: "ASC", occurredAt: "ASC", id: "ASC" },
      });
      const omittedInquiryRows: Record<string, number> = {};
      for (const table of [
        "inquiry_actions",
        "inquiry_messages",
        "inquiry_internal_notes",
        "inquiry_audit_events",
        "inquiry_notifications",
      ]) {
        const [count] = await m.query(`SELECT COUNT(*) AS n FROM ${table}`);
        omittedInquiryRows[table] = Number(count.n);
      }
      snapshot = {
        version: 1,
        capturedAt,
        documents,
        revisions,
        media,
        usage,
        events,
        inquiries,
        lines,
        inquiryHistory,
        omittedInquiryRows,
        sourceGaps,
        catalog: {
          version: 1,
          capturedAt: capturedAt.toISOString(),
          source: {
            rows: await m
              .getRepository(CatalogProduct)
              .createQueryBuilder("p")
              .addSelect("p.privateNotes")
              .orderBy("p.id", "ASC")
              .getMany(),
            translations: await m.find(CatalogTranslation, {
              order: { productId: "ASC", locale: "ASC" },
            }),
            terms: await m.find(CatalogTerm, { order: { kind: "ASC", id: "ASC" } }),
            packages: await m.find(CatalogPackage, { order: { id: "ASC" } }),
          },
          published: {
            development: await readPublishedMySqlCatalog(m, false),
            production: await readPublishedMySqlCatalog(m, true),
          },
        },
        publicCases: await editorialCases(m, documents, revisions),
      };
    } finally {
      try {
        await runner.query("ROLLBACK");
      } finally {
        await runner.release();
      }
    }
    return { ...snapshot, files: await scanFiles(snapshot.media) };
  } finally {
    if (source.isInitialized) await source.destroy();
  }
}
