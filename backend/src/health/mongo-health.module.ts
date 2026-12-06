import { Controller, Get, Header, Inject, Module, ServiceUnavailableException } from "@nestjs/common";
import { ENVIRONMENT } from "../config/configuration.module.js";
import type { MongoRuntimeEnvironment } from "../config/mongo-runtime-environment.js";
import { MongoConnection } from "../database/mongodb/connection.js";
import { MongoRuntimeModule } from "../database/mongodb/runtime.module.js";
import { catalogCollections } from "../catalog/mongo-catalog.schema.js";
import { editorialCollections } from "../content/mongo-editorial.schema.js";
import { operationalSchemas } from "../database/mongodb/operational-schema.js";
import { publicImportStateCollection } from "../database/mongodb/public-import-state.js";
import { customerAuthCollectionNames } from "../database/mongodb/customer-auth-schema.js";

const publicCollections = [
  ...Object.values(catalogCollections),
  ...Object.values(editorialCollections),
];
const previewCollections = [...publicCollections, publicImportStateCollection];
const requiredCollections = [
  ...publicCollections,
  ...operationalSchemas.map((schema) => schema.name),
];

export async function mongoSchemaReady(connection: MongoConnection, readOnlyPreview = false,
  customerAuth = false) {
  await connection.ping();
  await connection.run(async (db, _client, signal) => {
    const present = new Set((await db.listCollections({}, { nameOnly: true, signal }).toArray())
      .filter((item) => item.type === "collection").map((item) => item.name));
    if ((readOnlyPreview ? [...previewCollections,
      ...(customerAuth ? customerAuthCollectionNames : [])] : requiredCollections)
      .some((name) => !present.has(name)))
      throw new Error("MongoDB runtime schema is incomplete");
    if (readOnlyPreview && !(await db.collection<{ _id: string }>(publicImportStateCollection)
      .findOne({ _id: "current" }, { signal })))
      throw new Error("MongoDB public import is incomplete");
  });
}

@Controller("health")
class MongoHealthController {
  constructor(private readonly connection: MongoConnection,
    @Inject(ENVIRONMENT) private readonly environment: MongoRuntimeEnvironment) {}

  @Get("live")
  @Header("Cache-Control", "no-store")
  live() { return { status: "ok" }; }

  @Get("ready")
  @Header("Cache-Control", "no-store")
  async ready() {
    try {
      await mongoSchemaReady(this.connection, this.environment.readOnlyPreview,
        this.environment.customerAuth);
    }
    catch { throw new ServiceUnavailableException(); }
    return { status: "ok" };
  }
}

@Module({ imports: [MongoRuntimeModule], controllers: [MongoHealthController] })
export class MongoHealthModule {}
