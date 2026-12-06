import { test } from "node:test";
import assert from "node:assert/strict";
import { customerRouteAvailable } from "../src/http/configure-mongo-customer-http.js";
import { customerAuthDefinitions } from "../src/database/mongodb/customer-auth-schema.js";
import { requireCustomerProxyEvidence } from "../src/config/customer-proxy-gate.js";
import { assertUnchanged, type CustomerBackup } from
  "../src/database/mongodb/customer-auth-manage.js";

test("customer runtime exposes only existing account contracts and public reads", () => {
  for (const [method, path] of [
    ["GET", "/auth/session"], ["POST", "/auth/register"],
    ["POST", "/auth/login"], ["POST", "/auth/logout"],
    ["POST", "/auth/verification/resend"],
    ["POST", "/auth/email-code/status"], ["POST", "/auth/email-code/resend"],
    ["POST", "/auth/verification/confirm"],
    ["POST", "/auth/password/forgot"], ["POST", "/auth/password/code"],
    ["POST", "/auth/password/reset"], ["GET", "/account/profile"],
    ["PATCH", "/account/profile"], ["POST", "/account/password"],
    ["GET", "/products"], ["GET", "/recipes"], ["GET", "/content/home"],
  ]) assert.equal(customerRouteAvailable(method!, path!), true, `${method} ${path}`);
  for (const [method, path] of [
    ["GET", "/account/inquiries"], ["POST", "/account/inquiries"],
    ["GET", "/staff/access"], ["POST", "/staff-security/enrollment"],
    ["POST", "/products"], ["PATCH", "/content/home"],
    ["POST", "/auth/unknown"],
  ]) assert.equal(customerRouteAvailable(method!, path!), false, `${method} ${path}`);
});

test("customer operational schema excludes staff and inquiries", () => {
  const names = customerAuthDefinitions.map((item) => item.name);
  assert.deepEqual(names, ["auth_users", "auth_sessions", "auth_action_tokens",
    "auth_email_code_limits", "auth_email_codes", "auth_password_reset_grants",
    "operational_rate_limits"]);
  assert.equal(customerAuthDefinitions.reduce((n, item) => n + item.indexes.length, 0), 15);
  assert.ok(customerAuthDefinitions.every((item) => item.validator.$jsonSchema));
});

test("customer activation refuses preview proxy trust and unverified forwarded addresses", () => {
  for (const value of ["", "127.0.0.1/32", " 127.0.0.1/32 ",
    "0.0.0.0/0", "10.0.0.0/8", "::1/128"])
    assert.throws(() => requireCustomerProxyEvidence({
      GM25_AUTH_PROXY_VERIFIED: "true", TRUST_PROXY_CIDRS: value,
    }), /verified, bounded Render proxy trust/);
  assert.throws(() => requireCustomerProxyEvidence({
    TRUST_PROXY_CIDRS: "10.2.3.0/24",
  }), /verified, bounded Render proxy trust/);
  assert.doesNotThrow(() => requireCustomerProxyEvidence({
    GM25_AUTH_PROXY_VERIFIED: "true", TRUST_PROXY_CIDRS: "10.2.3.0/24",
  }));
});

test("production schema guard refuses altered public data and existing customer records", () => {
  const baseline: CustomerBackup = { version: 1, database: "GM25", capturedAt: new Date(),
    collections: [{ name: "catalog_products", metadata: { name: "catalog_products" },
      indexes: [{ name: "_id_" }], documents: [{ _id: "original", slug: "original" }] }] };
  const unchanged = structuredClone(baseline);
  assert.doesNotThrow(() => assertUnchanged(baseline, unchanged));
  unchanged.collections[0]!.documents = [{ _id: "original", slug: "changed" }];
  assert.throws(() => assertUnchanged(baseline, unchanged), /Existing GM25 collections changed/);
  const withCustomer = structuredClone(baseline);
  withCustomer.collections.push({ name: "auth_users", metadata: { name: "auth_users" },
    indexes: [], documents: [{ id: "existing" }] });
  assert.throws(() => assertUnchanged(baseline, withCustomer), /contains records/);
});
