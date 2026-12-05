import { Controller, Get, Module, Param, Query } from "@nestjs/common";
import { DatabaseModule } from "../database/database.module.js";
import { MongoModule } from "../database/mongodb/mongodb.module.js";
import { MongoRuntimeModule } from "../database/mongodb/runtime.module.js";
import { PUBLIC_CATALOG_READER } from "./catalog-reader.js";
import { CatalogService } from "./catalog.service.js";
import { parseCatalogQuery } from "./catalog.query.js";
import { MongoCatalogReader } from "./mongo-catalog.reader.js";
import { MySqlCatalogReader } from "./mysql-catalog.reader.js";

export const MONGO_CATALOG = Symbol("MONGO_CATALOG");

@Controller("products")
class CatalogController {
  constructor(private readonly catalog: CatalogService) {}
  @Get() list(@Query() raw: Record<string, unknown>) {
    return this.catalog.list(
      parseCatalogQuery(raw, [
        "lang",
        "q",
        "category",
        "brand",
        "usage",
        "size",
        "use",
        "sort",
        "page",
        "pageSize",
      ]),
    );
  }
  @Get("filters") filters(@Query() raw: Record<string, unknown>) {
    return this.catalog.filters(parseCatalogQuery(raw, ["lang", "use"]));
  }
  @Get("featured") featured(@Query() raw: Record<string, unknown>) {
    return this.catalog.featured(parseCatalogQuery(raw, ["lang"]).lang);
  }
  @Get("lookup") lookup(@Query() raw: Record<string, unknown>) {
    const q = parseCatalogQuery(raw, ["lang", "ids"]);
    return this.catalog.lookup(q.ids, q.lang);
  }
  @Get(":id/related") related(@Param("id") id: string, @Query() raw: Record<string, unknown>) {
    return this.catalog.related(id, parseCatalogQuery(raw, ["lang"]).lang);
  }
  @Get(":id") detail(@Param("id") id: string, @Query() raw: Record<string, unknown>) {
    return this.catalog.detail(id, parseCatalogQuery(raw, ["lang"]).lang);
  }
}
@Module({
  imports: [DatabaseModule, MongoModule],
  controllers: [CatalogController],
  providers: [
    CatalogService,
    MySqlCatalogReader,
    MongoCatalogReader,
    { provide: PUBLIC_CATALOG_READER, useExisting: MySqlCatalogReader },
    {
      provide: MONGO_CATALOG,
      inject: [MongoCatalogReader],
      useFactory: (reader: MongoCatalogReader) => new CatalogService(reader),
    },
  ],
  exports: [MONGO_CATALOG],
})
export class CatalogModule {}

/** Alternate complete catalog module for the MongoDB-only application graph. */
@Module({
  imports: [MongoRuntimeModule],
  controllers: [CatalogController],
  providers: [
    CatalogService,
    MongoCatalogReader,
    { provide: PUBLIC_CATALOG_READER, useExisting: MongoCatalogReader },
  ],
  exports: [CatalogService],
})
export class MongoCatalogModule {}
