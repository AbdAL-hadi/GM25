import type { MigrationInterface, QueryRunner } from "typeorm";
export class EmailCodes1795942800000 implements MigrationInterface {
  name = "EmailCodes1795942800000";
  transaction = false;
  async up(r: QueryRunner) {
    await r.query(`CREATE TABLE auth_email_code_limits (
      bucket VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      windowStartedAt DATETIME(3) NOT NULL, sends INT NOT NULL, failures INT NOT NULL,
      nextSendAt DATETIME(3) NOT NULL, pendingId VARCHAR(64) NULL, activeId VARCHAR(64) NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await r.query(`CREATE TABLE auth_email_codes (
      id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      bucket VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      userId VARCHAR(36) NULL, purpose VARCHAR(16) NOT NULL,
      sessionHash VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      securityVersion INT NOT NULL, verifier VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      state VARCHAR(16) NOT NULL, failures INT NOT NULL, expiresAt DATETIME(3) NOT NULL,
      recipient VARCHAR(254) NOT NULL, lang VARCHAR(2) NOT NULL, returnTo VARCHAR(2000) NOT NULL,
      INDEX email_code_user (userId,purpose), INDEX email_code_expiry (expiresAt),
      CONSTRAINT email_code_user_fk FOREIGN KEY(userId) REFERENCES auth_users(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await r.query(`CREATE TABLE auth_password_reset_grants (
      tokenHash VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      userId VARCHAR(36) NOT NULL, sessionHash VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      securityVersion INT NOT NULL, expiresAt DATETIME(3) NOT NULL, consumedAt DATETIME(3) NULL,
      INDEX password_grant_user (userId), INDEX password_grant_expiry (expiresAt),
      CONSTRAINT password_grant_user_fk FOREIGN KEY(userId) REFERENCES auth_users(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    // Retain historical rows, but explicitly retire every old email-link authorization.
    await r.query(
      "UPDATE auth_action_tokens SET consumedAt=UTC_TIMESTAMP() WHERE consumedAt IS NULL",
    );
  }
  async down(r: QueryRunner) {
    for (const table of [
      "auth_email_codes",
      "auth_password_reset_grants",
      "auth_email_code_limits",
    ])
      if (Number((await r.query(`SELECT COUNT(*) n FROM ${table}`))[0].n))
        throw new Error(
          "Email-code rollback refused: retained security records require an operator retention decision.",
        );
    for (const table of [
      "auth_password_reset_grants",
      "auth_email_codes",
      "auth_email_code_limits",
    ])
      await r.query(`DROP TABLE ${table}`);
    // A rollback never revives retired link tokens.
  }
}
