import fs from "node:fs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EmailCodes1795942800000 } from "../.tmp/email-code-build/database/migrations/1795942800000-EmailCodes.js";
import { emailCodeSourceDigest } from "./email-code-source-digest.mjs";
export async function applyNativeEmailCodes(admin, { local }) {
  assert.equal(local.NODE_ENV, "development");
  assert.equal(local.DB_HOST, "127.0.0.1");
  assert.equal(local.DB_PORT, "3306");
  assert.equal(local.DB_DATABASE, "voic_development");
  assert.equal(local.DB_USERNAME, "voic_app");
  const proof = JSON.parse(fs.readFileSync(".tmp/email-code-verification.json", "utf8"));
  assert.equal(proof.passed, true);
  assert.equal(proof.sourceDigest, emailCodeSourceDigest());
  assert.ok(Date.now() - Date.parse(proof.checkedAt) < 6 * 60 * 60_000);
  await admin.changeUser({ database: "voic_development" });
  const [history] = await admin.query("SELECT name FROM voic_migrations ORDER BY id");
  const expected = [
    "PublicCatalog1795435200000",
    "CustomerAccounts1795478400000",
    "CustomerInquiries1795521600000",
    "StaffInquiryWorkflow1795525200000",
    "ContentWorkspace1795532400000",
    "StaffSecurity1795608000000",
    "OperationalLimits1795611600000",
    "EmailCodes1795942800000",
  ];
  assert.ok(
    history.length === 7 ||
      (history.length === 8 && history.at(-1).name === "EmailCodes1795942800000"),
  );
  assert.deepEqual(
    history.map((r) => r.name),
    expected.slice(0, history.length),
  );
  const newTables = ["auth_email_code_limits", "auth_email_codes", "auth_password_reset_grants"];
  const [all] = await admin.query(
    "SELECT TABLE_NAME name FROM information_schema.tables WHERE table_schema=DATABASE()",
  );
  const tables = all
    .map((r) => r.name)
    .filter((n) => n !== "voic_migrations" && !newTables.includes(n));
  const fingerprint = async () => {
    const out = {};
    for (const table of tables) {
      assert.match(table, /^[a-z_]+$/);
      const [rows] = await admin.query(`SELECT * FROM \`${table}\``);
      // Only outstanding legacy link authorizations are intentionally retired by this migration.
      const serialized = rows
        .map((r) => {
          const x = { ...r };
          if (table === "auth_action_tokens") delete x.consumedAt;
          return JSON.stringify(x);
        })
        .sort();
      out[table] = createHash("sha256").update(JSON.stringify(serialized)).digest("hex");
    }
    return out;
  };
  const before = await fingerprint();
  if (history.length === 7) {
    assert.ok(newTables.every((n) => !all.some((t) => t.name === n)));
    await new EmailCodes1795942800000().up({
      query: async (sql, params) => (await admin.query(sql, params))[0],
    });
    await admin.query("INSERT INTO voic_migrations(timestamp,name) VALUES(?,?)", [
      1795942800000,
      "EmailCodes1795942800000",
    ]);
  }
  assert.deepEqual(await fingerprint(), before);
  const [[outstanding]] = await admin.query(
    "SELECT COUNT(*) n FROM auth_action_tokens WHERE consumedAt IS NULL",
  );
  assert.equal(Number(outstanding.n), 0);
  // Table-level grants use the literal schema identifier. Wildcard escaping applies
  // only to database-level grants (db.*); it would name a different schema here.
  for (const table of newTables)
    await admin.query(
      `GRANT SELECT,INSERT,UPDATE,DELETE ON \`voic_development\`.\`${table}\` TO 'voic_app'@'localhost'`,
    );
  const result = {
    passed: true,
    checkedAt: new Date().toISOString(),
    applied: history.length === 7 ? 1 : 0,
    preservedExistingTables: tables.length,
    legacyLinksRetired: true,
    newTableGrantsOnly: true,
  };
  fs.writeFileSync(
    ".tmp/email-code-development-verification.json",
    JSON.stringify(result, null, 2),
  );
  process.stdout.write(
    "PASS: additive email-code migration and only new VOIC table grants; existing rows retained, old link authorizations retired. Restart VOIC yourself after final source checks.\n",
  );
}
