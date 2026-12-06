import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { Global, Module } from "@nestjs/common";
import { ConfigurationError } from "./environment.js";
import { ENVIRONMENT } from "./configuration.module.js";
import {
  atlasMongoSettings, loadMongoEnvironment, testMongoSettings, type MongoSettings,
} from "../database/mongodb/settings.js";

export type MongoRuntimeEnvironment = Readonly<{
  nodeEnv: "development" | "test" | "production";
  host: string;
  port: number;
  corsOrigins: readonly string[];
  trustProxy: readonly string[];
  frontendDist?: string;
  readOnlyPreview?: boolean;
  customerAuth?: boolean;
  mongo: MongoSettings;
}>;

/** Mongo-only configuration does not inspect or require any MySQL variable. */
export function validateMongoRuntimeEnvironment(input: NodeJS.ProcessEnv): MongoRuntimeEnvironment {
  const fail = (field: string): never => { throw new ConfigurationError(`Invalid ${field} setting`); };
  const nodeEnv = input.NODE_ENV;
  if (nodeEnv !== "development" && nodeEnv !== "test" && nodeEnv !== "production")
    throw new ConfigurationError("Invalid NODE_ENV setting");
  const host = input.HOST;
  if (!host || !/^[a-zA-Z0-9.:-]+$/.test(host))
    throw new ConfigurationError("Invalid HOST setting");
  if (nodeEnv === "production" && host !== "0.0.0.0") fail("HOST");
  const port = Number(input.PORT);
  if (!/^\d+$/.test(input.PORT ?? "") || !Number.isInteger(port) || port < 1 || port > 65535)
    fail("PORT");
  const corsOrigins = (input.CORS_ORIGINS ?? "").split(",").map((value) => value.trim());
  if (corsOrigins.some((origin) => {
    try {
      const url = new URL(origin);
      return !["http:", "https:"].includes(url.protocol) || url.origin !== origin ||
        !!url.username || !!url.password || origin.includes("*") ||
        (nodeEnv === "production" && url.protocol !== "https:");
    } catch { return true; }
  })) fail("CORS_ORIGINS");
  const trustProxy = (input.TRUST_PROXY_CIDRS ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  if (trustProxy.some((value) => {
    const [ip, prefix, ...rest] = value.split("/");
    const family = isIP(ip ?? "");
    return !family || rest.length > 0 || (prefix !== undefined &&
      (!/^\d+$/.test(prefix) || Number(prefix) < 1 || Number(prefix) > (family === 4 ? 32 : 128)));
  })) fail("TRUST_PROXY_CIDRS");
  if (nodeEnv === "production" && !trustProxy.length) fail("TRUST_PROXY_CIDRS");
  const frontendDist = input.STATIC_FRONTEND_DIR || undefined;
  if ((nodeEnv === "production" && !frontendDist) || (frontendDist && !isAbsolute(frontendDist)))
    fail("STATIC_FRONTEND_DIR");
  const target = input.MONGODB_RUNTIME_TARGET ?? "GM25";
  if (target !== "GM25" && target !== "GM25_test") fail("MONGODB_RUNTIME_TARGET");
  if (target === "GM25_test" && nodeEnv !== "test") fail("MONGODB_RUNTIME_TARGET");
  const readOnlyPreview = input.GM25_RENDER_PREVIEW === "true";
  if (input.GM25_RENDER_PREVIEW !== undefined && !["true", "false"].includes(input.GM25_RENDER_PREVIEW))
    fail("GM25_RENDER_PREVIEW");
  if (readOnlyPreview && (nodeEnv !== "production" || target !== "GM25" ||
    input.MONGODB_RUNTIME_TARGET !== "GM25")) fail("GM25_RENDER_PREVIEW");
  const customerAuth = input.GM25_CUSTOMER_AUTH === "true";
  if (input.GM25_CUSTOMER_AUTH !== undefined &&
    !["true", "false"].includes(input.GM25_CUSTOMER_AUTH)) fail("GM25_CUSTOMER_AUTH");
  if (customerAuth && !((nodeEnv === "production" && readOnlyPreview && target === "GM25") ||
    (nodeEnv === "test" && target === "GM25_test"))) fail("GM25_CUSTOMER_AUTH");
  const mongo = target === "GM25_test" ? testMongoSettings(input) : atlasMongoSettings(input);
  return Object.freeze({
    nodeEnv, host, port, corsOrigins: Object.freeze([...new Set(corsOrigins)]),
    trustProxy: Object.freeze(trustProxy), frontendDist, mongo, readOnlyPreview, customerAuth,
  });
}

export function loadMongoRuntimeEnvironment(): MongoRuntimeEnvironment {
  return validateMongoRuntimeEnvironment(loadMongoEnvironment());
}

@Global()
@Module({
  providers: [{ provide: ENVIRONMENT, useFactory: loadMongoRuntimeEnvironment }],
  exports: [ENVIRONMENT],
})
export class MongoRuntimeConfigurationModule {}
