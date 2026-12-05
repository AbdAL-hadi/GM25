import { Inject, Injectable } from "@nestjs/common";
import type { Decimal128 } from "mongodb";
import { ENVIRONMENT } from "../config/configuration.module.js";
import type { Environment } from "../config/environment.js";
import { MongoConnection } from "../database/mongodb/connection.js";
import {
  catalogApprovalScopes,
  type CatalogReader,
  type CatalogSnapshot,
} from "./catalog-reader.js";
import type {
  CatalogPackage,
  CatalogTerm,
  CatalogTranslation,
  Locale,
} from "./catalog.entities.js";
import { catalogCollections } from "./mongo-catalog.schema.js";

export type MongoCatalogProduct = CatalogSnapshot["rows"][number] & {
  translations: Partial<Record<Locale, Pick<CatalogTranslation, "published" | "fields">>>;
};

export type MongoCatalogPackage = Omit<CatalogPackage, "amount"> & { amount: Decimal128 | null };

@Injectable()
export class MongoCatalogReader implements CatalogReader {
  constructor(
    private readonly connection: MongoConnection,
    @Inject(ENVIRONMENT) private readonly env: Pick<Environment, "nodeEnv">,
  ) {}

  async read(): Promise<CatalogSnapshot> {
    return this.connection.run(async (db, client, signal, maxTimeMS) => {
      const names = Object.values(catalogCollections);
      const collections = await db
        .listCollections({ name: { $in: names }, type: "collection" }, { nameOnly: true, signal })
        .toArray();
      if (collections.length !== names.length)
        throw new Error("MongoDB catalog schema is incomplete");
      return client.withSession({ snapshot: true }, async (session) => {
        const options = { session, signal, maxTimeMS };
        const products = await db
          .collection<MongoCatalogProduct>(catalogCollections.products)
          .find(
            {
              published: true,
              approvalScope: { $in: catalogApprovalScopes(this.env.nodeEnv === "production") },
            },
            {
              ...options,
              projection: { _id: 0, privateNotes: 0 },
              sort: { referenceOrder: 1, id: 1 },
            },
          )
          .toArray();
        const terms = await db
          .collection<CatalogTerm>(catalogCollections.terms)
          .find({ published: true }, { ...options, projection: { _id: 0 } })
          .toArray();
        const packages = await db
          .collection<MongoCatalogPackage>(catalogCollections.packages)
          .find(
            { published: true },
            { ...options, projection: { _id: 0 }, sort: { position: 1, id: 1 } },
          )
          .toArray();
        const translations: CatalogTranslation[] = [];
        const rows = products.map(({ translations: embedded, ...product }) => {
          for (const locale of ["ar", "en"] as const) {
            const translation = embedded[locale];
            if (translation?.published)
              translations.push({ productId: product.id, locale, ...translation });
          }
          return product;
        });
        return {
          rows,
          translations,
          terms,
          packages: packages.map((pack) => ({ ...pack, amount: pack.amount?.toString() ?? null })),
        };
      });
    });
  }
}
