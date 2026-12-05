import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import type { AddressInfo } from "node:net";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { serveFrontend } from "../src/http/frontend-assets.js";

test("single-service static assets and SPA routes exclude API paths during database outage", async () => {
  const directory = mkdtempSync(join(tmpdir(), "voic-static-test-"));
  const server = express();
  let listener: ReturnType<typeof server.listen> | undefined;
  try {
    writeFileSync(join(directory, "index.html"), "<main>VOIC shell</main>");
    writeFileSync(join(directory, "asset.js"), "window.VOIC = true;");
    serveFrontend(
      { getHttpAdapter: () => ({ getInstance: () => server }) } as NestExpressApplication,
      directory,
    );
    server.use("/api/v1", (_request, response) =>
      response.status(404).json({ code: "NOT_FOUND" }),
    );
    listener = await new Promise((resolve) => {
      const opened = server.listen(0, "127.0.0.1", () => resolve(opened));
    });
    const base = `http://127.0.0.1:${(listener!.address() as AddressInfo).port}`;
    for (const path of ["/", "/products/ghazal", "/account?lang=ar"]) {
      const result = await fetch(base + path, { headers: { Accept: "text/html" } });
      assert.equal(result.status, 200);
      assert.equal(await result.text(), "<main>VOIC shell</main>");
    }
    const asset = await fetch(base + "/asset.js");
    assert.equal(asset.status, 200);
    assert.equal(await asset.text(), "window.VOIC = true;");
    const api = await fetch(base + "/api/v1/missing", { headers: { Accept: "text/html" } });
    assert.equal(api.status, 404);
    assert.deepEqual(await api.json(), { code: "NOT_FOUND" });
    assert.equal((await fetch(base + "/missing.js")).status, 404);
  } finally {
    if (listener) await new Promise<void>((resolve) => listener!.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});
