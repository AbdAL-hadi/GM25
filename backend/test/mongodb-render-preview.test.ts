import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Controller, Get } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { catalogCollections } from "../src/catalog/mongo-catalog.schema.js";
import { editorialCollections } from "../src/content/mongo-editorial.schema.js";
import { publicImportStateCollection } from "../src/database/mongodb/public-import-state.js";
import { MongoConnection } from "../src/database/mongodb/connection.js";
import { configureMongoRenderPreview, previewRateLimiter } from
  "../src/http/configure-mongo-render-preview.js";

@Controller("products")
class ProductProbe {
  @Get() list() { return { items: [] }; }
}

test("Render preview serves the SPA and public API, refuses protected paths, and only reads MongoDB", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gm25-render-preview-"));
  await writeFile(join(directory, "index.html"), "<main>GM25 preview</main>");
  const names = [...Object.values(catalogCollections), ...Object.values(editorialCollections),
    publicImportStateCollection];
  const operations: string[] = [];
  let markerPresent = true;
  const connection = {
    ping: async () => { operations.push("ping"); },
    run: async (work: (db: any, client: any, signal: AbortSignal) => Promise<unknown>) =>
      work({
        listCollections: () => ({ toArray: async () => {
          operations.push("listCollections");
          return names.map((name) => ({ name, type: "collection" }));
        } }),
        collection: () => ({ findOne: async () => markerPresent ? { _id: "current" } : null }),
      }, null, AbortSignal.timeout(1000)),
  };
  const env = {
    nodeEnv: "production" as const, host: "127.0.0.1", port: 0,
    corsOrigins: ["https://gm25.onrender.com"], trustProxy: ["127.0.0.1/32"],
    frontendDist: directory, readOnlyPreview: true,
    mongo: { database: "GM25", uri: "", timeoutMs: 1000, requireTls: true },
  };
  const module = await Test.createTestingModule({
    controllers: [ProductProbe], providers: [{ provide: MongoConnection, useValue: connection }],
  }).compile();
  const app = module.createNestApplication<NestExpressApplication>();
  try {
    configureMongoRenderPreview(app, env);
    await app.listen(0, "127.0.0.1");
    const address = app.getHttpServer().address();
    if (!address || typeof address === "string") throw new Error("Unexpected address");
    const base = `http://127.0.0.1:${address.port}`;
    assert.equal((await fetch(`${base}/products/example`, { headers: { Accept: "text/html" } })).status, 200);
    const publicResponse = await fetch(`${base}/api/v1/products`);
    assert.equal(publicResponse.status, 200);
    assert.deepEqual(await publicResponse.json(), { items: [] });
    for (const path of ["auth/session", "account/inquiries", "staff/content", "staff-security/status"]) {
      const response = await fetch(`${base}/api/v1/${path}`);
      assert.equal(response.status, 503);
      assert.equal((await response.json() as { code: string }).code, "PREVIEW_UNAVAILABLE");
    }
    const write = await fetch(`${base}/api/v1/products`, { method: "POST" });
    assert.equal(write.status, 503);
    assert.equal((await write.json() as { code: string }).code, "PREVIEW_UNAVAILABLE");
    assert.equal((await fetch(`${base}/api/v1/unknown`)).status, 404);
    markerPresent = false;
    assert.equal((await fetch(`${base}/api/v1/products`)).status, 503);
    assert.ok(operations.length >= 6);
    assert.ok(operations.every((operation) => ["ping", "listCollections"].includes(operation)));
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("read-only preview limit is bounded without persistent writes", async () => {
  const take = previewRateLimiter();
  await take("http", "one", 1, 60_000);
  await assert.rejects(take("http", "one", 1, 60_000),
    (error: unknown) => error instanceof Error && "status" in error && error.status === 429);
  await take("http", "two", 1, 60_000);
});
