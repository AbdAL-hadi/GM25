import { contentEntities } from "../content/content.entities.js";
import { emailCodeEntities } from "../auth/email-code.entities.js";
import { securityEntities } from "../security/security.entities.js";
import { join } from "node:path";
import type { DataSourceOptions } from "typeorm";
import type { Environment } from "../config/environment.js";
import { catalogEntities } from "../catalog/catalog.entities.js";
import { authEntities } from "../auth/auth.entities.js";
import { inquiryEntities } from "../inquiries/inquiry.entities.js";
import { workflowEntities } from "../inquiries/workflow.entities.js";

export function databaseOptions(env: Environment): DataSourceOptions {
  const ssl = env.dbTls
    ? {
        rejectUnauthorized: true,
        verifyIdentity: true,
        ...(env.dbTlsCa ? { ca: env.dbTlsCa } : {}),
      }
    : undefined;
  return {
    type: "mysql",
    host: env.dbHost,
    port: env.dbPort,
    database: env.dbDatabase,
    username: env.dbUsername,
    password: env.dbPassword,
    ssl,
    charset: "utf8mb4",
    timezone: "Z",
    synchronize: false,
    dropSchema: false,
    migrationsRun: false,
    entities: [
      ...catalogEntities,
      ...authEntities,
      ...emailCodeEntities,
      ...inquiryEntities,
      ...workflowEntities,
      ...contentEntities,
      ...securityEntities,
    ],
    migrations: [join(import.meta.dirname, "migrations", "*.js")],
    migrationsTableName: "voic_migrations",
    migrationsTransactionMode: "each",
    connectTimeout: env.dbTimeoutMs,
    maxQueryExecutionTime: env.dbTimeoutMs,
    enableQueryTimeout: true,
    multipleStatements: false,
    poolSize: 5,
    extra: { waitForConnections: true, queueLimit: 10, enableKeepAlive: true },
    logging: false,
    // Slow-query and migration logging must not print SQL, parameters or credentials.
    logger: {
      logQuery() {},
      logQueryError() {},
      logQuerySlow() {},
      logSchemaBuild() {},
      logMigration() {},
      log() {},
    },
  };
}
