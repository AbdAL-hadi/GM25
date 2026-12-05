import "reflect-metadata";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { DataSource } from "typeorm";
import { ConfigurationError, validateEnvironment } from "../config/environment.js";
import { databaseOptions } from "../database/options.js";
import { rollbackMediaRoot } from "./rollback-files.js";

const loopback = ["127.0.0.1", "localhost", "::1"];
const approvedDestination = Symbol("approved rollback destination");

export function rollbackTargetSettings(input: NodeJS.ProcessEnv) {
  const keys = [
    "DB_HOST",
    "DB_PORT",
    "DB_DATABASE",
    "DB_USERNAME",
    "DB_PASSWORD",
    "DB_TLS",
    "DB_TIMEOUT_MS",
    "DB_SERVER_UUID",
    "MEDIA_ROOT",
  ] as const;
  const missing = keys.filter((key) => !input[`ROLLBACK_${key}`]?.trim());
  if (missing.length)
    throw new ConfigurationError(
      `Missing explicit rollback settings: ${missing.map((key) => `ROLLBACK_${key}`).join(", ")}`,
    );
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.ROLLBACK_DB_SERVER_UUID!))
    throw new ConfigurationError("ROLLBACK_DB_SERVER_UUID must identify the approved MySQL server");
  const env = validateEnvironment({
    ...Object.fromEntries(keys.map((key) => [key, input[`ROLLBACK_${key}`]])),
    NODE_ENV: "production",
    HOST: "127.0.0.1",
    PORT: "3000",
    CORS_ORIGINS: "https://rollback.invalid",
    DB_TLS_CA_FILE: input.ROLLBACK_DB_TLS_CA_FILE,
  });
  if (
    /^voic_rollback_test_|^test\b/i.test(env.dbDatabase) ||
    env.dbUsername === "voic_rollback" ||
    input.DB_DATABASE?.toLowerCase() === env.dbDatabase.toLowerCase() ||
    input.DB_USERNAME?.toLowerCase() === env.dbUsername.toLowerCase()
  )
    throw new ConfigurationError(
      "Rollback settings must identify a dedicated operational destination",
    );
  if (input.MEDIA_ROOT && input.MEDIA_ROOT === input.ROLLBACK_MEDIA_ROOT)
    throw new ConfigurationError("Rollback media root must be separate from the active root");
  return {
    env,
    mediaRoot: input.ROLLBACK_MEDIA_ROOT!,
    serverUuid: input.ROLLBACK_DB_SERVER_UUID!.toLowerCase(),
  };
}

export async function verifyRollbackSchema(
  source: DataSource,
  database: string,
  serverUuid: string,
) {
  const [identity] = await source.query(
    "SELECT DATABASE() AS name, @@server_uuid AS uuid, @@read_only AS readOnly, @@super_read_only AS superReadOnly",
  );
  if (identity?.name !== database || identity.uuid?.toLowerCase() !== serverUuid)
    throw new Error("Rollback MySQL identity mismatch");
  if (Number(identity.readOnly) !== 0 || Number(identity.superReadOnly) !== 0)
    throw new Error("Rollback MySQL server is read-only");
  const tables: { name: string; engine: string }[] = await source.query(
    "SELECT TABLE_NAME AS name, ENGINE AS engine FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA=DATABASE()",
  );
  const columns: { tableName: string; name: string; nullable: string }[] = await source.query(
    "SELECT TABLE_NAME AS tableName, COLUMN_NAME AS name, IS_NULLABLE AS nullable FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE()",
  );
  const requiredTables = new Map<string, string[]>([
    ["voic_migrations", ["name"]],
    ["rollback_editorial_checkpoint", ["runId", "appliedSequence", "frozenSequence"]],
    ["rollback_editorial_applied", ["sequence", "operationId", "eventHash"]],
    ...source.entityMetadatas.map(
      (entity) =>
        [entity.tableName, entity.columns.map((column) => column.databaseName)] as [
          string,
          string[],
        ],
    ),
  ]);
  const gaps: string[] = [];
  for (const [name, fields] of requiredTables) {
    if (!tables.some((table) => table.name === name && table.engine === "InnoDB")) {
      gaps.push(`${name} (InnoDB)`);
      continue;
    }
    gaps.push(
      ...fields
        .filter(
          (field) => !columns.some((column) => column.tableName === name && column.name === field),
        )
        .map((field) => `${name}.${field}`),
    );
  }
  for (const table of ["staff_editorial_events", "inquiry_audit_events"]) {
    if (
      !columns.some(
        (column) =>
          column.tableName === table && column.name === "requestId" && column.nullable === "YES",
      )
    )
      gaps.push(`${table}.requestId (nullable)`);
  }
  if (gaps.length) throw new Error(`Rollback schema gaps: ${gaps.join(", ")}`);
  const keys: { tableName: string; name: string; field: string }[] =
    await source.query(`SELECT TABLE_NAME AS tableName, INDEX_NAME AS name, COLUMN_NAME AS field
    FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND NON_UNIQUE=0
    AND TABLE_NAME IN ('rollback_editorial_checkpoint','rollback_editorial_applied')`);
  const keyColumn = (table: string, field: string, primary = false) =>
    keys.some(
      (key) =>
        key.tableName === table &&
        key.field === field &&
        (!primary || key.name === "PRIMARY") &&
        keys.filter((other) => other.tableName === table && other.name === key.name).length === 1,
    );
  if (
    !keyColumn("rollback_editorial_checkpoint", "runId", true) ||
    !keyColumn("rollback_editorial_applied", "sequence", true) ||
    !keyColumn("rollback_editorial_applied", "operationId")
  )
    throw new Error("Rollback schema gaps: checkpoint or event ledger unique keys");
  if (!(await source.query("SELECT id FROM content_write_lock WHERE id=1")).length)
    throw new Error("Rollback schema gaps: editorial coordination row");
  const applied: { name: string }[] = await source.query("SELECT name FROM voic_migrations");
  const pending = source.migrations
    .map((migration) => migration.name || migration.constructor.name)
    .filter((name) => !applied.some((row) => row.name === name));
  if (pending.length) throw new Error(`Missing approved migrations: ${pending.join(", ")}`);
  return {
    transactionalTables: requiredTables.size,
    migrations: source.migrations.length,
    nullableRequestIds: 2,
  };
}

export async function openRollbackDestination(input: NodeJS.ProcessEnv) {
  const settings = rollbackTargetSettings(input);
  let media: string;
  try {
    media = await rollbackMediaRoot(settings.mediaRoot);
    await access(media, constants.R_OK | constants.W_OK);
  } catch {
    throw new Error("Rollback storage is not an accessible canonical directory");
  }
  const source = new DataSource(databaseOptions(settings.env));
  try {
    try {
      await source.initialize();
    } catch {
      throw new Error("Rollback MySQL connection failed before schema verification");
    }
    if (settings.env.dbTls || !loopback.includes(settings.env.dbHost)) {
      const [tls] = await source.query("SHOW SESSION STATUS LIKE 'Ssl_cipher'");
      if (!tls?.Value) throw new Error("Rollback MySQL connection failed verified TLS check");
    }
    const checks = {
      ...(await verifyRollbackSchema(source, settings.env.dbDatabase, settings.serverUuid)),
      storageAccessible: true,
    };
    return {
      [approvedDestination]: true as const,
      source,
      mediaRoot: media,
      serverUuid: settings.serverUuid,
      database: settings.env.dbDatabase,
      checks,
    };
  } catch (error) {
    if (source.isInitialized) await source.destroy();
    throw error;
  }
}

export type RollbackDestination = Awaited<ReturnType<typeof openRollbackDestination>>;

export function isApprovedRollbackDestination(
  destination: RollbackDestination,
  source: DataSource,
) {
  return (
    destination[approvedDestination] === true &&
    destination.source === source &&
    source.isInitialized
  );
}

export async function preflightRollbackTarget(input: NodeJS.ProcessEnv) {
  const destination = await openRollbackDestination(input);
  try {
    return destination.checks;
  } finally {
    await destination.source.destroy();
  }
}
