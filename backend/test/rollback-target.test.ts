import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { rollbackTargetSettings } from "../src/content/rollback-target.js";

const target = {
  ROLLBACK_DB_HOST: "mysql.example.test",
  ROLLBACK_DB_PORT: "3306",
  ROLLBACK_DB_DATABASE: "voic_rollback_ready",
  ROLLBACK_DB_USERNAME: "dedicated_replay",
  ROLLBACK_DB_PASSWORD: "unit-test-password-201",
  ROLLBACK_DB_TLS: "true",
  ROLLBACK_DB_TIMEOUT_MS: "3000",
  ROLLBACK_DB_SERVER_UUID: "fa279e82-572b-43b0-a4a5-8777ce810453",
  ROLLBACK_MEDIA_ROOT: path.resolve(".tmp/rollback-target-unit"),
};

test("rollback target requires explicit separate settings and never falls back to the application or test database", () => {
  assert.throws(() => rollbackTargetSettings({ DB_HOST: "127.0.0.1" }), /ROLLBACK_DB_HOST/);
  assert.throws(
    () => rollbackTargetSettings({ ...target, ROLLBACK_DB_DATABASE: "voic_rollback_test_1234" }),
    /dedicated operational/,
  );
  assert.throws(
    () => rollbackTargetSettings({ ...target, DB_DATABASE: target.ROLLBACK_DB_DATABASE }),
    /dedicated operational/,
  );
  assert.throws(
    () => rollbackTargetSettings({ ...target, DB_USERNAME: target.ROLLBACK_DB_USERNAME }),
    /dedicated operational/,
  );
  assert.throws(
    () => rollbackTargetSettings({ ...target, MEDIA_ROOT: target.ROLLBACK_MEDIA_ROOT }),
    /separate/,
  );
  assert.throws(
    () => rollbackTargetSettings({ ...target, ROLLBACK_DB_TLS: "false" }),
    /requires DB_TLS=true/,
  );
  assert.equal(rollbackTargetSettings(target).env.dbTls, true);
});
