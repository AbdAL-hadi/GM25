import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Test } from "@nestjs/testing";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { ENVIRONMENT } from "../src/config/configuration.module.js";
import { MongoConnection } from "../src/database/mongodb/connection.js";
import { loadMongoEnvironment, testMongoSettings } from "../src/database/mongodb/settings.js";
import { configureMongoHttp } from "../src/http/configure-mongo-http.js";
import { MongoPublicPreviewModule } from "../src/mongo-public-preview.module.js";

test("single Nest process serves SPA and JSON API while MongoDB readiness fails closed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gm25-single-service-"));
  await writeFile(join(directory, "index.html"), "<main>GM25 shell</main>");
  await writeFile(join(directory, "app.js"), "window.GM25 = true;");
  const settings = testMongoSettings(loadMongoEnvironment());
  const env = {
    nodeEnv: "production" as const, host: "127.0.0.1", port: 0,
    corsOrigins: ["https://gm25.example.test"], trustProxy: ["127.0.0.1"],
    frontendDist: directory, mongo: settings,
  };
  const module = await Test.createTestingModule({ imports: [MongoPublicPreviewModule] })
    .overrideProvider(ENVIRONMENT).useValue(env).compile();
  const app = module.createNestApplication<NestExpressApplication>();
  const connection = app.get(MongoConnection);
  let bucket = "";
  let ownedBucket = false;
  try {
    configureMongoHttp(app, env);
    await app.listen(0, "127.0.0.1");
    const address = app.getHttpServer().address();
    if (!address || typeof address === "string") throw new Error("Unexpected HTTP address");
    const base = `http://127.0.0.1:${address.port}`;
    const ip = `198.18.${randomBytes(1)[0]}.${randomBytes(1)[0]}`;
    bucket = createHash("sha256").update(`http:${ip}`).digest("hex");
    assert.equal(await connection.run((db) => db.collection("operational_rate_limits").countDocuments({ bucket })), 0);
    ownedBucket = true;
    const api = await fetch(`${base}/api/v1/no-such-route`, {
      headers: { Accept: "application/json", "X-Forwarded-For": ip },
    });
    assert.equal(api.status, 404);
    assert.match(api.headers.get("content-type") ?? "", /json/);
    assert.equal((await connection.run((db) => db.collection("operational_rate_limits").findOne({ bucket })))?.hits, 1);
    assert.equal((await fetch(`${base}/products/example`, { headers: { Accept: "text/html" } })).status, 200);
    assert.equal(await (await fetch(`${base}/app.js`)).text(), "window.GM25 = true;");
    assert.equal((await fetch(`${base}/api/v1/health/live`)).status, 200);
    const realPing = connection.ping;
    connection.ping = async () => { throw new Error("isolated simulated outage"); };
    try {
      assert.equal((await fetch(`${base}/products/example`, { headers: { Accept: "text/html" } })).status, 200);
      assert.equal((await fetch(`${base}/api/v1/products`, { headers: { "X-Forwarded-For": ip } })).status, 503);
      assert.equal((await fetch(`${base}/api/v1/health/live`)).status, 200);
      assert.equal((await fetch(`${base}/api/v1/health/ready`)).status, 503);
    } finally {
      connection.ping = realPing;
    }
  } finally {
    try {
      if (ownedBucket)
        await connection.run((db) => db.collection("operational_rate_limits").deleteOne({ bucket }));
    } finally {
      await app.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
});
