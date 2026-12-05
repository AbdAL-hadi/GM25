import { Module } from "@nestjs/common";
import { MongoIdentityCoreModule } from "./auth/mongo-identity.store.js";
import { MongoCatalogModule } from "./catalog/catalog.module.js";
import { MongoPublicContentModule } from "./content/mongo-public-content.module.js";
import { MongoHealthModule } from "./health/mongo-health.module.js";

/** Integration preview only: protected routes are deliberately absent until their stores are complete. */
@Module({
  imports: [MongoCatalogModule, MongoPublicContentModule, MongoHealthModule,
    MongoIdentityCoreModule],
})
export class MongoPublicPreviewModule {}
