import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { validateMongoRuntimeEnvironment } from "../src/config/mongo-runtime-environment.js";

test("MongoDB runtime configuration starts without any MySQL settings", () => {
  const input: NodeJS.ProcessEnv = {
    NODE_ENV: "production", HOST: "0.0.0.0", PORT: "10000",
    CORS_ORIGINS: "https://gm25.example.test",
    TRUST_PROXY_CIDRS: "127.0.0.1/32",
    STATIC_FRONTEND_DIR: resolve("../frontend/dist"),
    MONGODB_URI: "mongodb+srv://user:placeholder@example.invalid/GM25",
  };
  const env = validateMongoRuntimeEnvironment(input);
  assert.equal(env.mongo.database, "GM25");
  assert.equal(env.port, 10000);
  assert.equal("dbHost" in env, false);
  const preview = validateMongoRuntimeEnvironment({ ...input,
    MONGODB_RUNTIME_TARGET: "GM25", GM25_RENDER_PREVIEW: "true" });
  assert.equal(preview.readOnlyPreview, true);
  assert.equal(preview.customerAuth, false);
  const customer = validateMongoRuntimeEnvironment({ ...input,
    MONGODB_RUNTIME_TARGET: "GM25", GM25_RENDER_PREVIEW: "true",
    GM25_CUSTOMER_AUTH: "true" });
  assert.equal(customer.customerAuth, true);
  assert.throws(() => validateMongoRuntimeEnvironment({ ...input,
    GM25_CUSTOMER_AUTH: "true" }), /GM25_CUSTOMER_AUTH/);
  assert.throws(() => validateMongoRuntimeEnvironment({ ...input,
    MONGODB_RUNTIME_TARGET: "GM25", GM25_RENDER_PREVIEW: "true",
    GM25_CUSTOMER_AUTH: "yes" }), /GM25_CUSTOMER_AUTH/);
  assert.throws(() => validateMongoRuntimeEnvironment({ ...input,
    GM25_RENDER_PREVIEW: "true" }), /GM25_RENDER_PREVIEW/);
  assert.throws(() => validateMongoRuntimeEnvironment({ ...input,
    MONGODB_RUNTIME_TARGET: "GM25_test", GM25_RENDER_PREVIEW: "true" }),
    /MONGODB_RUNTIME_TARGET|GM25_RENDER_PREVIEW/);
  assert.throws(() => validateMongoRuntimeEnvironment({ ...input, MONGODB_URI: "secret-invalid-uri" }),
    (error: unknown) => error instanceof Error && !error.message.includes("secret-invalid-uri"));
  assert.throws(() => validateMongoRuntimeEnvironment({ ...input, TRUST_PROXY_CIDRS: "" }),
    /TRUST_PROXY_CIDRS/);
  assert.throws(() => validateMongoRuntimeEnvironment({ ...input, STATIC_FRONTEND_DIR: "" }),
    /STATIC_FRONTEND_DIR/);
  assert.throws(() => validateMongoRuntimeEnvironment({ ...input, MONGODB_RUNTIME_TARGET: "GM25_test" }),
    /MONGODB_RUNTIME_TARGET/);
  const testSettings = validateMongoRuntimeEnvironment({
    NODE_ENV: "test", HOST: "127.0.0.1", PORT: "3000",
    CORS_ORIGINS: "http://127.0.0.1:8443", MONGODB_RUNTIME_TARGET: "GM25_test",
    MONGODB_TEST_URI: "mongodb+srv://test:placeholder@example.invalid/GM25_test",
  });
  assert.equal(testSettings.mongo.database, "GM25_test");
  assert.equal(validateMongoRuntimeEnvironment({
    NODE_ENV: "test", HOST: "127.0.0.1", PORT: "3000",
    CORS_ORIGINS: "http://127.0.0.1:8443", MONGODB_RUNTIME_TARGET: "GM25_test",
    MONGODB_TEST_URI: "mongodb+srv://test:placeholder@example.invalid/GM25_test",
    GM25_CUSTOMER_AUTH: "true",
  }).customerAuth, true);
  assert.throws(() => validateMongoRuntimeEnvironment({
    NODE_ENV: "test", HOST: "127.0.0.1", PORT: "3000",
    CORS_ORIGINS: "http://127.0.0.1:8443", MONGODB_RUNTIME_TARGET: "GM25_test",
    MONGODB_URI: input.MONGODB_URI,
  }), /MONGODB_TEST_URI/);
});
