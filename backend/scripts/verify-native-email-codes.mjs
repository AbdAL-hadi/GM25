import "reflect-metadata";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DataSource } from "typeorm";
import { loadEnvironment } from "../.tmp/email-code-build/config/environment.js";
import { databaseOptions } from "../.tmp/email-code-build/database/options.js";
import { emailCodeKey } from "../.tmp/email-code-build/auth/email-code.crypto.js";
let source,
  stage = "local configuration";
try {
  const env = loadEnvironment();
  assert.equal(env.nodeEnv, "development");
  assert.equal(env.dbHost, "127.0.0.1");
  assert.equal(env.dbDatabase, "voic_development");
  assert.equal(env.dbUsername, "voic_app");
  emailCodeKey();
  stage = "migration apply evidence";
  const evidence = JSON.parse(
    fs.readFileSync(".tmp/email-code-development-verification.json", "utf8"),
  );
  assert.equal(evidence.passed, true);
  source = new DataSource(databaseOptions(env));
  await source.initialize();
  stage = "schema and application grants";
  assert.equal(await source.showMigrations(), false);
  assert.equal(Number((await source.query("SELECT COUNT(*) n FROM voic_migrations"))[0].n), 8);
  for (const table of [
    "auth_email_code_limits",
    "auth_email_codes",
    "auth_password_reset_grants",
  ]) {
    await source.query(`SELECT * FROM ${table} LIMIT 0`);
    const permissions = await source.query(
      "SELECT PRIVILEGE_TYPE p FROM information_schema.TABLE_PRIVILEGES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?",
      [table],
    );
    assert.deepEqual(permissions.map((r) => r.p).sort(), ["DELETE", "INSERT", "SELECT", "UPDATE"]);
  }
  const [otherGrants] = await source.query(
    "SELECT COUNT(*) n FROM information_schema.TABLE_PRIVILEGES WHERE TABLE_SCHEMA<>DATABASE() AND TABLE_NAME IN ('auth_email_code_limits','auth_email_codes','auth_password_reset_grants')",
  );
  assert.equal(Number(otherGrants.n), 0);
  assert.equal(
    Number(
      (await source.query("SELECT COUNT(*) n FROM auth_action_tokens WHERE consumedAt IS NULL"))[0]
        .n,
    ),
    0,
  );
  const notifications = await source.query(
    "SELECT state,COUNT(*) n FROM inquiry_notifications GROUP BY state",
  );
  fs.writeFileSync(
    ".tmp/email-code-development-verification.json",
    JSON.stringify(
      {
        ...evidence,
        readCheckedAt: new Date().toISOString(),
        applicationSchemaAccess: true,
        migrations: 8,
        notifications: Object.fromEntries(notifications.map((r) => [r.state, Number(r.n)])),
        writesDuringReadCheck: 0,
      },
      null,
      2,
    ),
  );
  process.stdout.write(
    "PASS: read-only native application schema/grants check, eight migrations, legacy links retired. No API server, mail worker or account write was started.\n",
  );
} catch {
  process.stderr.write(
    `Native email-code read check stopped at ${stage}. No secrets or SQL printed.\n`,
  );
  process.exitCode = 1;
} finally {
  if (source?.isInitialized) await source.destroy();
}
