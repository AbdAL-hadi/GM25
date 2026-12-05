import type { NestExpressApplication } from "@nestjs/platform-express";
import { takeMongoRateLimit } from "../auth/mongo-rate-limit.js";
import type { MongoRuntimeEnvironment } from "../config/mongo-runtime-environment.js";
import { MongoConnection } from "../database/mongodb/connection.js";
import { configureHttp } from "./configure-http.js";

/** The production API gate uses Atlas readiness and one shared persistent counter. */
export function configureMongoHttp(app: NestExpressApplication, env: MongoRuntimeEnvironment) {
  const connection = app.get(MongoConnection);
  configureHttp(app, env, {
    isReady: () => connection.ping().then(() => true, () => false),
    take: (scope, identity, limit, windowMs) =>
      connection.run((db) => takeMongoRateLimit(db, scope, identity, limit, windowMs)),
  });
}
