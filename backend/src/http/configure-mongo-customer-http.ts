import type { NestExpressApplication } from "@nestjs/platform-express";
import type { NextFunction, Request, Response } from "express";
import { takeMongoRateLimit } from "../auth/mongo-rate-limit.js";
import type { MongoRuntimeEnvironment } from "../config/mongo-runtime-environment.js";
import { MongoConnection } from "../database/mongodb/connection.js";
import { mongoSchemaReady } from "../health/mongo-health.module.js";
import { configureHttp } from "./configure-http.js";

const customerRoutes: Readonly<Record<string, readonly string[]>> = {
  "/auth/session": ["GET", "HEAD"],
  "/auth/register": ["POST"],
  "/auth/login": ["POST"],
  "/auth/logout": ["POST"],
  "/auth/verification/resend": ["POST"],
  "/auth/email-code/status": ["POST"],
  "/auth/email-code/resend": ["POST"],
  "/auth/verification/confirm": ["POST"],
  "/auth/password/forgot": ["POST"],
  "/auth/password/code": ["POST"],
  "/auth/password/reset": ["POST"],
  "/account/profile": ["GET", "HEAD", "PATCH"],
  "/account/password": ["POST"],
};

export function customerRouteAvailable(method: string, path: string) {
  if (customerRoutes[path]?.includes(method)) return true;
  return ["GET", "HEAD", "OPTIONS"].includes(method) &&
    !/^\/(?:auth|account|staff|staff-security)(?:\/|$)/.test(path);
}

/** Persistent limits and an exact allowlist; other protected and all unrelated writes stay shut. */
export function configureMongoCustomerHttp(app: NestExpressApplication,
  env: MongoRuntimeEnvironment): void {
  if (!env.customerAuth || !((env.nodeEnv === "production" && env.readOnlyPreview &&
    env.mongo.database === "GM25") ||
    (env.nodeEnv === "test" && env.mongo.database === "GM25_test")))
    throw new Error("Invalid customer MongoDB runtime configuration");
  const connection = app.get(MongoConnection);
  configureHttp(app, env, {
    isReady: () => mongoSchemaReady(connection, true, true).then(() => true, () => false),
    take: (scope, identity, limit, windowMs) => connection.run((db) =>
      takeMongoRateLimit(db, scope, identity, limit, windowMs)),
    shouldCheck: (request) => request.method !== "OPTIONS" &&
      customerRouteAvailable(request.method,
        request.path.replace(/^\/api\/v1(?=\/|$)/, "")),
  });
  app.use("/api/v1", (request: Request, response: Response, next: NextFunction) => {
    if (customerRouteAvailable(request.method, request.path)) return next();
    response.status(503).json({
      statusCode: 503, code: "PREVIEW_UNAVAILABLE",
      message: "This feature is not available in the MongoDB preview.",
      requestId: response.getHeader("X-Request-Id"),
    });
  });
}
