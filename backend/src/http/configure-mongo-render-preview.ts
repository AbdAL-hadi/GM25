import { createHash } from "node:crypto";
import { HttpException } from "@nestjs/common";
import type { NestExpressApplication } from "@nestjs/platform-express";
import type { NextFunction, Request, Response } from "express";
import type { MongoRuntimeEnvironment } from "../config/mongo-runtime-environment.js";
import { MongoConnection } from "../database/mongodb/connection.js";
import { mongoSchemaReady } from "../health/mongo-health.module.js";
import { configureHttp } from "./configure-http.js";

/** One-instance public-preview limit; no MongoDB or MySQL writes occur on GET routes. */
export function previewRateLimiter() {
  const counters = new Map<string, { expires: number; hits: number }>();
  return async (scope: string, identity: string, limit: number, windowMs: number) => {
    const now = Date.now();
    const key = createHash("sha256").update(`${scope}:${identity}`).digest("hex");
    let current = counters.get(key);
    if (!current || current.expires <= now) {
      if (counters.size >= 10_000) {
        for (const [name, value] of counters)
          if (value.expires <= now) counters.delete(name);
      }
      if (counters.size >= 10_000 && !counters.has(key))
        throw new HttpException("Too many requests", 429);
      current = { expires: now + windowMs, hits: 0 };
      counters.set(key, current);
    }
    if (++current.hits > limit) throw new HttpException("Too many requests", 429);
  };
}

export function configureMongoRenderPreview(app: NestExpressApplication,
  env: MongoRuntimeEnvironment): void {
  if (!env.readOnlyPreview || env.nodeEnv !== "production" || env.mongo.database !== "GM25")
    throw new Error("Invalid read-only Render preview configuration");
  const connection = app.get(MongoConnection);
  const unavailable = (method: string, path: string) =>
    !["GET", "HEAD", "OPTIONS"].includes(method) ||
    /^\/(?:auth|account|staff|staff-security)(?:\/|$)/.test(path);
  configureHttp(app, env, {
    isReady: () => mongoSchemaReady(connection, true).then(() => true, () => false),
    take: previewRateLimiter(),
    shouldCheck: (request) => request.method !== "OPTIONS" && !unavailable(request.method,
      request.path.replace(/^\/api\/v1(?=\/|$)/, "")),
  });
  app.use("/api/v1", (request: Request, response: Response, next: NextFunction) => {
    if (!unavailable(request.method, request.path)) return next();
    response.status(503).json({
      statusCode: 503, code: "PREVIEW_UNAVAILABLE",
      message: "This feature is not available in the MongoDB preview.",
      requestId: response.getHeader("X-Request-Id"),
    });
  });
}
