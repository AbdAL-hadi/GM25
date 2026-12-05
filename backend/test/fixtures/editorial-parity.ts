import assert from "node:assert/strict";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { HttpException } from "@nestjs/common";
import { DataSource, In } from "typeorm";
import { loadEnvironment } from "../../src/config/environment.js";
import { databaseOptions } from "../../src/database/options.js";
import {
  ContentDocument,
  ContentMedia,
  ContentRevision,
} from "../../src/content/content.entities.js";
import { mysqlEditorialUnit } from "../../src/content/editorial-storage.js";
import { publicEditorialDocs } from "../../src/content/editorial-workflow.js";
import { LocalMediaStorage } from "../../src/content/media.service.js";
import type { MongoEditorialStore } from "../../src/content/mongo-editorial.store.js";

type Case = {
  production: boolean;
  kind: "pages" | "recipes";
  query: Record<string, string>;
  id?: string;
};

export async function outcome(run: () => Promise<unknown>) {
  try {
    return { value: await run() };
  } catch (error) {
    if (error instanceof HttpException)
      return { status: error.getStatus(), error: error.getResponse() };
    throw error;
  }
}

async function missingMedia(rows: ContentMedia[]) {
  const root = new LocalMediaStorage().root();
  const uploads: string[] = [],
    originals: string[] = [];
  let uploadsChecked = 0,
    originalsChecked = 0;
  for (const row of rows.filter((entry) => !entry.archived)) {
    const upload = row.source === "upload";
    if (upload) uploadsChecked++;
    else originalsChecked++;
    const valid = upload
      ? !!row.filename && /^[a-f0-9-]{36}\.webp$/.test(row.filename)
      : /^\/assets\/[A-Za-z0-9/_.-]+$/.test(row.url) && !row.url.includes("..");
    const file = valid
      ? upload
        ? path.join(root, row.filename!)
        : path.resolve("../frontend/public", row.url.slice(1))
      : null;
    const exists =
      file &&
      (await lstat(file).then(
        (info) => info.isFile() && !info.isSymbolicLink(),
        () => false,
      ));
    if (!exists) (upload ? uploads : originals).push(row.id);
  }
  return {
    missingUploads: uploads,
    missingOriginals: originals,
    registered: rows.length,
    uploadsChecked,
    originalsChecked,
  };
}

export async function collectMySqlParity() {
  const source = new DataSource(databaseOptions(loadEnvironment()));
  try {
    await source.initialize();
    const runner = source.createQueryRunner();
    try {
      await runner.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
      await runner.query("START TRANSACTION WITH CONSISTENT SNAPSHOT");
      const m = runner.manager;
      const documents = await m.findBy(ContentDocument, { kind: In(["pages", "recipes"]) });
      assert.ok(documents.some(({ kind, publishedId }) => kind === "pages" && publishedId));
      assert.ok(documents.some(({ kind, publishedId }) => kind === "recipes" && publishedId));
      const revisions = await m.findBy(ContentRevision, {
        documentKey: In(documents.map(({ key }) => key)),
      });
      const media = await m.find(ContentMedia);
      const cases: Case[] = [];
      for (const production of [false, true])
        for (const lang of ["ar", "en"]) {
          const recipes = { production, kind: "recipes" as const };
          const queries: Record<string, string>[] = [
            { lang },
            { lang, page: "2", pageSize: "1" },
            { lang, page: "999", pageSize: "1" },
            { lang, category: "sweets-baking" },
            { lang, category: "invalid" },
            { lang, status: "draft" },
          ];
          for (const query of queries) cases.push({ ...recipes, query });
          for (const doc of documents) {
            cases.push({
              production,
              kind: doc.kind as "pages" | "recipes",
              query: { lang },
              id: doc.id,
            });
            if (doc.slug !== doc.id)
              cases.push({
                production,
                kind: doc.kind as "pages" | "recipes",
                query: { lang },
                id: doc.slug,
              });
          }
          cases.push(
            { ...recipes, query: { lang }, id: "missing-editorial-recipe" },
            { production, kind: "pages", query: { lang, page: "2" }, id: "home" },
            { production, kind: "pages", query: { lang }, id: "missing-editorial-page" },
          );
          const first = revisions.find((r) =>
            documents.some((d) => d.kind === "recipes" && d.publishedId === r.id),
          );
          const keyword = String(first?.body[lang === "ar" ? "titleAr" : "titleEn"] ?? "")
            .trim()
            .split(/\s+/)[0];
          if (keyword) cases.push({ ...recipes, query: { lang, q: keyword } });
          if (first?.body.productIds?.[0])
            cases.push({ ...recipes, query: { lang, productId: first.body.productIds[0] } });
        }
      const expected = [];
      for (const item of cases)
        expected.push(
          await outcome(() =>
            publicEditorialDocs(
              (read) => read(mysqlEditorialUnit(m)),
              item.production,
              item.kind,
              item.query,
              item.id,
            ),
          ),
        );
      return { documents, revisions, cases, expected, media: await missingMedia(media) };
    } finally {
      try {
        await runner.query("ROLLBACK");
      } finally {
        await runner.release();
      }
    }
  } finally {
    if (source.isInitialized) await source.destroy();
  }
}

export async function verifyEditorialParity(
  store: MongoEditorialStore,
  snapshot: Awaited<ReturnType<typeof collectMySqlParity>>,
) {
  for (const [index, item] of snapshot.cases.entries()) {
    const actual = await outcome(() =>
      store.publicDocs(item.production, item.kind, item.query, item.id),
    );
    assert.deepEqual(actual, snapshot.expected[index], `Public content parity case ${index + 1}`);
  }
}
