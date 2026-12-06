import { Module } from "@nestjs/common";
import { MongoCatalogModule } from "./catalog/catalog.module.js";
import { MongoPublicContentModule } from "./content/mongo-public-content.module.js";
import { MongoHealthModule } from "./health/mongo-health.module.js";

/** Read-only public API until protected MongoDB workflows and source transfer are complete. */
@Module({ imports: [MongoCatalogModule, MongoPublicContentModule, MongoHealthModule] })
export class MongoRenderPreviewModule {}
