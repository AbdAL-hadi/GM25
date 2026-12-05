import { Inject, Injectable, ServiceUnavailableException } from "@nestjs/common";
import { In, type DataSource, type EntityManager } from "typeorm";
import { ENVIRONMENT } from "../config/configuration.module.js";
import type { Environment } from "../config/environment.js";
import { DATABASE_SOURCE, DatabaseService } from "../database/database.service.js";
import {
  catalogApprovalScopes,
  type CatalogReader,
  type CatalogSnapshot,
} from "./catalog-reader.js";
import {
  CatalogPackage,
  CatalogProduct,
  CatalogTerm,
  CatalogTranslation,
} from "./catalog.entities.js";

export async function readPublishedMySqlCatalog(
  manager: EntityManager,
  production: boolean,
): Promise<CatalogSnapshot> {
  const rows = await manager.find(CatalogProduct, {
    where: {
      published: true,
      approvalScope: production ? "approved" : In(catalogApprovalScopes(false)),
    },
    order: { referenceOrder: "ASC", id: "ASC" },
  });
  const translations = await manager.find(CatalogTranslation, { where: { published: true } });
  const terms = await manager.find(CatalogTerm, { where: { published: true } });
  const packages = await manager.find(CatalogPackage, {
    where: { published: true },
    order: { position: "ASC", id: "ASC" },
  });
  return { rows, translations, terms, packages };
}

@Injectable()
export class MySqlCatalogReader implements CatalogReader {
  constructor(
    @Inject(DATABASE_SOURCE) private readonly source: DataSource,
    private readonly database: DatabaseService,
    @Inject(ENVIRONMENT) private readonly env: Environment,
  ) {}

  async read() {
    if (!(await this.database.isReady())) throw new ServiceUnavailableException();
    return this.source.transaction("REPEATABLE READ", (manager) =>
      readPublishedMySqlCatalog(manager, this.env.nodeEnv === "production"),
    );
  }
}
