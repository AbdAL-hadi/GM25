import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdir, readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { loadEnvFile } from "node:process";

loadEnvFile(".env");
const uri = process.env.MONGODB_TEST_URI;
if (!uri) throw new Error("MONGODB_TEST_URI is required");
const runId = (await readFile(".tmp/current-history-run.txt", "utf8")).trim();
if (!/^[a-f0-9]{32}$/.test(runId)) throw new Error("Reviewed test scope is required");
const listener = createServer();
await new Promise((done) => listener.listen(0, "127.0.0.1", done));
const port = listener.address().port;
await new Promise((done) => listener.close(done));
const directory = resolve(`.tmp/mongo-preview-process-${randomUUID()}`);
await mkdir(directory, { recursive: false });
const env = { ...process.env };
for (const key of Object.keys(env))
  if (/^(?:DB_|MYSQL|MONGODB_URI$)/.test(key)) delete env[key];
Object.assign(env, {
  NODE_ENV: "test", HOST: "127.0.0.1", PORT: String(port),
  CORS_ORIGINS: `http://127.0.0.1:${port}`,
  MONGODB_RUNTIME_TARGET: "GM25_test", MONGODB_TEST_URI: uri,
  MONGODB_CONTENT_TEST_SCOPE: runId,
  STATIC_FRONTEND_DIR: resolve("../frontend/dist"),
});
const child = spawn(process.execPath, [resolve("dist/main.mongo-preview.js")], {
  cwd: directory, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
});
try {
  let startupTimer;
  await Promise.race([
    new Promise((done, reject) => {
      let output = "";
      child.stdout.on("data", (chunk) => {
        output += chunk.toString();
        if (output.includes("test-only MongoDB public preview listening")) done(undefined);
      });
      child.once("exit", () => reject(new Error("Preview exited before listening")));
    }),
    new Promise((_, reject) => {
      startupTimer = setTimeout(() => reject(new Error("Preview startup timed out")), 25_000);
    }),
  ]).finally(() => clearTimeout(startupTimer));
  const base = `http://127.0.0.1:${port}`;
  const routes = [
    ["/api/v1/health/live", 200], ["/api/v1/health/ready", 200],
    ["/api/v1/products?lang=ar", 200], ["/api/v1/content/privacy?lang=en", 200],
    ["/api/v1/recipes?lang=ar", 200], ["/api/v1/does-not-exist", 404],
    ["/products/example", 200],
  ];
  for (const [path, status] of routes) {
    const response = await fetch(base + path, { headers: { Accept: path.startsWith("/api") ? "application/json" : "text/html" } });
    if (response.status !== status) throw new Error(`Preview status differs for ${path}`);
    if (path === "/api/v1/products?lang=ar") {
      const body = await response.json();
      if (body.total !== 11) throw new Error("Catalog source differs");
    }
    if (path === "/api/v1/does-not-exist" && !response.headers.get("content-type")?.includes("json"))
      throw new Error("Unknown API route did not return JSON");
  }
  const allBrowserCases = process.argv.includes("--browser-all");
  if (process.argv.includes("--browser") || allBrowserCases) {
    const browserEnv = { ...process.env };
    for (const key of Object.keys(browserEnv))
      if (/^(?:DB_|MYSQL|MONGODB)|(?:PASSWORD|SECRET|TOKEN|_KEY$)/i.test(key))
        delete browserEnv[key];
    Object.assign(browserEnv, {
      VOIC_E2E_EXTERNAL_SERVERS: "yes", VOIC_E2E_FRONTEND_URL: base,
      VOIC_E2E_API_URL: base,
    });
    const browser = spawn(process.execPath, [
      resolve("../frontend/node_modules/@playwright/test/cli.js"),
      "test", "e2e/catalog.spec.ts", "--workers=1",
      ...(allBrowserCases ? [] : ["--grep", "real API read contracts|real API: homepage order"]),
    ], {
      cwd: resolve("../frontend"), env: browserEnv,
      stdio: "inherit", windowsHide: true,
    });
    const code = await new Promise((done) => browser.once("exit", done));
    if (code !== 0) throw new Error("MongoDB browser regression failed");
  }
  process.stdout.write(JSON.stringify({
    target: "GM25_test", sqlEnvironmentVariables: 0,
    routesChecked: routes.length, catalogProducts: 11, frontendServed: true,
    browserCases: allBrowserCases ? 9 : process.argv.includes("--browser") ? 2 : 0,
  }) + "\n");
} finally {
  if (child.exitCode === null) {
    const finished = new Promise((done) => child.once("exit", done));
    child.kill();
    await finished;
  }
  await rm(directory, { recursive: true });
}
