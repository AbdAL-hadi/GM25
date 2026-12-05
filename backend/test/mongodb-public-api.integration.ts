import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Test } from "@nestjs/testing";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { ENVIRONMENT } from "../src/config/configuration.module.js";
import { loadMongoEnvironment, testMongoSettings } from "../src/database/mongodb/settings.js";
import {
  MONGO_PUBLIC_CONTENT_SCOPE,
} from "../src/content/mongo-public-content.module.js";
import { MongoIdentityStore } from "../src/auth/mongo-identity.store.js";
import { MongoPublicPreviewModule } from "../src/mongo-public-preview.module.js";

test("Mongo-only HTTP graph serves existing catalog, pages, recipes and health without MySQL", async () => {
  const settings = testMongoSettings(loadMongoEnvironment());
  const runId = (await readFile(".tmp/current-history-run.txt", "utf8")).trim();
  assert.match(runId, /^[a-f0-9]{32}$/);
  const module = await Test.createTestingModule({
    imports: [MongoPublicPreviewModule],
  })
    .overrideProvider(ENVIRONMENT)
    .useValue({ nodeEnv: "test", mongo: settings })
    .overrideProvider(MONGO_PUBLIC_CONTENT_SCOPE)
    .useValue(runId)
    .compile();
  const app = module.createNestApplication<NestExpressApplication>();
  assert.ok(app.get(MongoIdentityStore));
  app.setGlobalPrefix("api/v1");
  try {
    await app.listen(0, "127.0.0.1");
    const address = app.getHttpServer().address();
    if (!address || typeof address === "string") throw new Error("Unexpected HTTP address");
    const base = `http://127.0.0.1:${address.port}/api/v1`;
    const cases = [
      ["health/live", 200], ["health/ready", 200],
      ["products?lang=ar", 200], ["products?lang=en&q=", 200],
      ["recipes?lang=ar", 200], ["recipes?lang=en", 200],
      ["content/privacy?lang=ar", 200], ["content/privacy?lang=en", 200],
      ["recipes/does-not-exist?lang=ar", 404],
    ] as const;
    for (const [path, expected] of cases) {
      const response = await fetch(`${base}/${path}`);
      assert.equal(response.status, expected, path);
    }
  } finally {
    await app.close();
  }
});
