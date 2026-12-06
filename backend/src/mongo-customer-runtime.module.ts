import { Module } from "@nestjs/common";
import { MongoAuthModule } from "./auth/mongo-auth.module.js";
import { MongoCatalogModule } from "./catalog/catalog.module.js";
import { MongoPublicContentModule } from "./content/mongo-public-content.module.js";
import { MongoHealthModule } from "./health/mongo-health.module.js";

/** Opt-in customer slice on the existing single-service MongoDB preview. */
@Module({ imports: [MongoCatalogModule, MongoPublicContentModule, MongoHealthModule,
  MongoAuthModule] })
export class MongoCustomerRuntimeModule {}
