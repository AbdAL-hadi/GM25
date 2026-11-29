import assert from "node:assert/strict";
import fs from "node:fs";
import { mock } from "node:test";
import { applyNativeEmailCodes } from "./native-email-code-administration.mjs";
import { emailCodeSourceDigest } from "./email-code-source-digest.mjs";

// Regression for literal table-level schema grants. All administrator SQL and evidence
// are intercepted; this probe neither accesses administrator credentials nor applies a migration.
export async function checkEmailCodeAdmin() {
  const digest = emailCodeSourceDigest(),
    read = fs.readFileSync.bind(fs),
    calls = [];
  const names = [
    "PublicCatalog1795435200000",
    "CustomerAccounts1795478400000",
    "CustomerInquiries1795521600000",
    "StaffInquiryWorkflow1795525200000",
    "ContentWorkspace1795532400000",
    "StaffSecurity1795608000000",
    "OperationalLimits1795611600000",
    "EmailCodes1795942800000",
  ];
  const tables = [
    "auth_users",
    "auth_action_tokens",
    "voic_migrations",
    "auth_email_code_limits",
    "auth_email_codes",
    "auth_password_reset_grants",
  ];
  const mocks = [];
  try {
    mocks.push(
      mock.method(fs, "readFileSync", (path, ...args) =>
        path === ".tmp/email-code-verification.json"
          ? JSON.stringify({
              passed: true,
              sourceDigest: digest,
              checkedAt: new Date().toISOString(),
            })
          : read(path, ...args),
      ),
    );
    mocks.push(
      mock.method(fs, "writeFileSync", (path) =>
        assert.equal(path, ".tmp/email-code-development-verification.json"),
      ),
    );
    mocks.push(mock.method(process.stdout, "write", () => true));
    await applyNativeEmailCodes(
      {
        async changeUser(value) {
          assert.deepEqual(value, { database: "voic_development" });
        },
        async query(sql) {
          calls.push(sql);
          if (sql === "SELECT name FROM voic_migrations ORDER BY id")
            return [names.map((name) => ({ name }))];
          if (sql.includes("information_schema.tables")) return [tables.map((name) => ({ name }))];
          if (sql.startsWith("SELECT * FROM")) return [[{ id: "retained-test-row" }]];
          if (sql.startsWith("SELECT COUNT(*) n FROM auth_action_tokens")) return [[{ n: 0 }]];
          assert.match(
            sql,
            /^GRANT SELECT,INSERT,UPDATE,DELETE ON `voic_development`\.`auth_(?:email_code_limits|email_codes|password_reset_grants)` TO 'voic_app'@'localhost'$/,
          );
          assert.ok(!sql.includes("\\"));
          return [[]];
        },
      },
      {
        local: {
          NODE_ENV: "development",
          DB_HOST: "127.0.0.1",
          DB_PORT: "3306",
          DB_DATABASE: "voic_development",
          DB_USERNAME: "voic_app",
        },
      },
    );
    assert.equal(calls.filter((sql) => sql.startsWith("GRANT ")).length, 3);
    assert.ok(!calls.some((sql) => /^(CREATE|DROP|INSERT|UPDATE|DELETE|REVOKE)\b/.test(sql)));
  } finally {
    for (const m of mocks.reverse()) m.mock.restore();
  }
}
