import { Controller, Get, Header, Module, ServiceUnavailableException } from "@nestjs/common";
import { MongoConnection } from "../database/mongodb/connection.js";
import { MongoRuntimeModule } from "../database/mongodb/runtime.module.js";
import { catalogCollections } from "../catalog/mongo-catalog.schema.js";
import { editorialCollections } from "../content/mongo-editorial.schema.js";
import { operationalSchemas } from "../database/mongodb/operational-schema.js";

const requiredCollections = [
  ...Object.values(catalogCollections),
  ...Object.values(editorialCollections),
  ...operationalSchemas.map((schema) => schema.name),
];

@Controller("health")
class MongoHealthController {
  constructor(private readonly connection: MongoConnection) {}

  @Get("live")
  @Header("Cache-Control", "no-store")
  live() { return { status: "ok" }; }

  @Get("ready")
  @Header("Cache-Control", "no-store")
  async ready() {
    try {
      await this.connection.run(async (db, _client, signal) => {
        await db.command({ ping: 1 }, { signal });
        const present = new Set((await db.listCollections({}, { nameOnly: true, signal }).toArray())
          .filter((item) => item.type === "collection").map((item) => item.name));
        if (requiredCollections.some((name) => !present.has(name)))
          throw new Error("MongoDB runtime schema is incomplete");
      });
    }
    catch { throw new ServiceUnavailableException(); }
    return { status: "ok" };
  }
}

@Module({ imports: [MongoRuntimeModule], controllers: [MongoHealthController] })
export class MongoHealthModule {}
