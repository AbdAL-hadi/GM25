import { test } from "node:test";
import assert from "node:assert/strict";
import { Test } from "@nestjs/testing";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { ENVIRONMENT } from "../src/config/configuration.module.js";
import { loadMongoEnvironment, testMongoSettings } from "../src/database/mongodb/settings.js";
import { MongoCatalogModule } from "../src/catalog/catalog.module.js";

test("MongoDB catalog serves real /api/v1 HTTP responses without a MySQL provider", async () => {
  const settings = testMongoSettings(loadMongoEnvironment());
  const module = await Test.createTestingModule({ imports: [MongoCatalogModule] })
    .overrideProvider(ENVIRONMENT).useValue({ nodeEnv: "development", mongo: settings })
    .compile();
  const app = module.createNestApplication<NestExpressApplication>();
  app.setGlobalPrefix("api/v1");
  try {
    await app.listen(0, "127.0.0.1");
    const address = app.getHttpServer().address();
    if (!address || typeof address === "string") throw new Error("Unexpected HTTP address");
    const root = `http://127.0.0.1:${address.port}/api/v1`;
    const list = await fetch(`${root}/products?lang=ar&page=1&pageSize=10`);
    assert.equal(list.status, 200);
    const body = await list.json() as { items: { id: string; slug: string }[]; total: number; totalPages: number };
    assert.equal(body.total, 11);
    assert.equal(body.items.length, 10);
    assert.equal(body.totalPages, 2);
    const product = body.items[0]!;
    const detail = await fetch(`${root}/products/${product.slug}?lang=en`);
    assert.equal(detail.status, 200);
    assert.equal((await detail.json() as { id: string }).id, product.id);
    const filters = await fetch(`${root}/products/filters?lang=en`);
    assert.equal(filters.status, 200);
    assert.ok(Array.isArray((await filters.json() as { groups: unknown[] }).groups));
    const missing = await fetch(`${root}/products/does-not-exist?lang=ar`);
    assert.equal(missing.status, 404);
  } finally {
    await app.close();
  }
});
