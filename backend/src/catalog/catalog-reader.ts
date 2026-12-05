import type {
  CatalogPackage,
  CatalogProduct,
  CatalogTerm,
  CatalogTranslation,
} from "./catalog.entities.js";

export const PUBLIC_CATALOG_READER = Symbol("PUBLIC_CATALOG_READER");

export type CatalogSnapshot = {
  rows: Omit<CatalogProduct, "privateNotes">[];
  translations: CatalogTranslation[];
  terms: CatalogTerm[];
  packages: CatalogPackage[];
};

export interface CatalogReader {
  read(): Promise<CatalogSnapshot>;
}

export function catalogApprovalScopes(production: boolean) {
  return production ? ["approved" as const] : ["development" as const, "approved" as const];
}
