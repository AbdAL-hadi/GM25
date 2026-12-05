import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { ENVIRONMENT } from "./config/configuration.module.js";
import { ConfigurationError } from "./config/environment.js";
import type { MongoRuntimeEnvironment } from "./config/mongo-runtime-environment.js";
import { configureMongoHttp } from "./http/configure-mongo-http.js";
import { MongoPublicPreviewModule } from "./mongo-public-preview.module.js";

/** Test-only process for real public HTTP/browser journeys while protected routes are being migrated. */
async function bootstrap() {
  if (process.env.NODE_ENV !== "test" || process.env.MONGODB_RUNTIME_TARGET !== "GM25_test")
    throw new ConfigurationError("MongoDB preview requires explicit test mode and GM25_test");
  if (Object.keys(process.env).some((key) => /^(?:DB_|MYSQL)/.test(key)))
    throw new ConfigurationError("MongoDB preview refuses SQL environment settings");
  const app = await NestFactory.create<NestExpressApplication>(MongoPublicPreviewModule, {
    bodyParser: false, logger: false, abortOnError: false,
  });
  try {
    const env = app.get<MongoRuntimeEnvironment>(ENVIRONMENT);
    if (env.mongo.database !== "GM25_test")
      throw new ConfigurationError("MongoDB preview requires GM25_test");
    configureMongoHttp(app, env);
    app.enableShutdownHooks(process.platform === "win32" ? ["SIGINT", "SIGBREAK"] : ["SIGINT", "SIGTERM"]);
    const server = app.getHttpServer();
    server.requestTimeout = 15_000;
    server.headersTimeout = 10_000;
    server.keepAliveTimeout = 5_000;
    await app.listen(env.port, env.host);
    process.stdout.write("GM25 test-only MongoDB public preview listening.\n");
  } catch (error) {
    await app.close();
    throw error;
  }
}

bootstrap().catch((error) => {
  process.stderr.write(error instanceof ConfigurationError
    ? `${error.message}\n`
    : "MongoDB public preview failed to start.\n");
  process.exitCode = 1;
});
