import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { ENVIRONMENT } from "./config/configuration.module.js";
import { ConfigurationError } from "./config/environment.js";
import type { MongoRuntimeEnvironment } from "./config/mongo-runtime-environment.js";
import { MongoConnection } from "./database/mongodb/connection.js";
import { verifyPreviewRole } from "./database/mongodb/preview-role.js";
import { configureMongoRenderPreview } from "./http/configure-mongo-render-preview.js";
import { MongoRenderPreviewModule } from "./mongo-render-preview.module.js";

async function bootstrap() {
  if (process.env.NODE_ENV !== "production" || process.env.GM25_RENDER_PREVIEW !== "true" ||
    process.env.MONGODB_RUNTIME_TARGET !== "GM25")
    throw new ConfigurationError("Render preview requires production mode and explicit GM25 target");
  const app = await NestFactory.create<NestExpressApplication>(MongoRenderPreviewModule, {
    bodyParser: false, logger: false, abortOnError: false,
  });
  try {
    const env = app.get<MongoRuntimeEnvironment>(ENVIRONMENT);
    await verifyPreviewRole(app.get(MongoConnection));
    configureMongoRenderPreview(app, env);
    app.enableShutdownHooks(process.platform === "win32" ? ["SIGINT", "SIGBREAK"] : ["SIGINT", "SIGTERM"]);
    const server = app.getHttpServer();
    server.requestTimeout = 15_000;
    server.headersTimeout = 10_000;
    server.keepAliveTimeout = 5_000;
    await app.listen(env.port, env.host);
    process.stdout.write("GM25 read-only MongoDB preview listening.\n");
  } catch (error) {
    await app.close();
    throw error;
  }
}

bootstrap().catch((error) => {
  process.stderr.write(error instanceof ConfigurationError
    ? `${error.message}\n` : "MongoDB Render preview failed to start.\n");
  process.exitCode = 1;
});
