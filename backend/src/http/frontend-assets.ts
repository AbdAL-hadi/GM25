import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import express, { type Request, type Response, type NextFunction } from "express";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { ConfigurationError } from "../config/environment.js";

export function serveFrontend(app: NestExpressApplication, directory: string): void {
  if (!isAbsolute(directory) || !existsSync(join(directory, "index.html")))
    throw new ConfigurationError("STATIC_FRONTEND_DIR must contain a built frontend index.html");
  const server = app.getHttpAdapter().getInstance() as express.Express;
  const staticFiles = express.static(directory, { index: false, fallthrough: true });
  server.use((request: Request, response: Response, next: NextFunction) => {
    if (/^\/api\/v1(?:\/|$)/.test(request.path)) return next();
    staticFiles(request, response, next);
  });
  server.use((request: Request, response: Response, next: NextFunction) => {
    if (!(["GET", "HEAD"].includes(request.method)) || /^\/api\/v1(?:\/|$)/.test(request.path))
      return next();
    if (request.path.includes(".") || !request.accepts("html")) return next();
    response.sendFile(join(directory, "index.html"));
  });
}
