import { Controller, Get, Inject, Module, Param, Query, Res } from "@nestjs/common";
import type { Response } from "express";
import { ENVIRONMENT } from "../config/configuration.module.js";
import type { MongoRuntimeEnvironment } from "../config/mongo-runtime-environment.js";
import { MongoConnection } from "../database/mongodb/connection.js";
import { MongoRuntimeModule } from "../database/mongodb/runtime.module.js";
import { GridFsMediaStorage } from "./gridfs-media.js";
import { MongoEditorialStore } from "./mongo-editorial.store.js";

export const MONGO_PUBLIC_CONTENT_SCOPE = Symbol("MONGO_PUBLIC_CONTENT_SCOPE");

@Controller()
class MongoPublicContentController {
  constructor(
    private readonly store: MongoEditorialStore,
    private readonly connection: MongoConnection,
    @Inject(ENVIRONMENT) private readonly environment: MongoRuntimeEnvironment,
  ) {}

  @Get("recipes")
  list(@Query() query: Record<string, unknown>) {
    return this.store.publicDocs(this.environment.nodeEnv === "production" &&
      !this.environment.readOnlyPreview, "recipes", query);
  }

  @Get("recipes/:id")
  recipe(@Param("id") id: string, @Query() query: Record<string, unknown>) {
    return this.store.publicDocs(this.environment.nodeEnv === "production" &&
      !this.environment.readOnlyPreview, "recipes", query, id);
  }

  @Get("content/:id")
  page(@Param("id") id: string, @Query() query: Record<string, unknown>) {
    return this.store.publicDocs(this.environment.nodeEnv === "production" &&
      !this.environment.readOnlyPreview, "pages", query, id);
  }

  @Get("media/:file")
  async media(@Param("file") filename: string, @Res() response: Response) {
    await this.store.publicMediaMetadata(this.environment.nodeEnv === "production" &&
      !this.environment.readOnlyPreview, filename);
    const bytes = await this.connection.run((db) => new GridFsMediaStorage(db).get(filename));
    response.type("image/webp").send(bytes);
  }
}

@Module({
  imports: [MongoRuntimeModule],
  controllers: [MongoPublicContentController],
  providers: [
    {
      provide: MONGO_PUBLIC_CONTENT_SCOPE,
      inject: [ENVIRONMENT],
      useFactory: (environment: MongoRuntimeEnvironment) => {
        const runId = process.env.MONGODB_CONTENT_TEST_SCOPE;
        if (runId === undefined) return undefined;
        if (environment.nodeEnv !== "test" || environment.mongo.database !== "GM25_test" ||
          !/^[a-f0-9]{32}$/.test(runId))
          throw new Error("Content test scope requires GM25_test in test mode");
        return runId;
      },
    },
    {
      provide: MongoEditorialStore,
      inject: [MongoConnection, MONGO_PUBLIC_CONTENT_SCOPE],
      useFactory: (connection: MongoConnection, scope?: string) =>
        new MongoEditorialStore(connection, scope),
    },
  ],
})
export class MongoPublicContentModule {}
