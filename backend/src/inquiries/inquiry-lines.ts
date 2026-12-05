import { BadRequestException } from "@nestjs/common";
import {
  CatalogPackage,
  CatalogProduct,
  CatalogTerm,
  CatalogTranslation,
} from "../catalog/catalog.entities.js";
import type { InquiryLineInput } from "./inquiry.entities.js";

type InquiryCatalogRow = CatalogPackage | CatalogProduct | CatalogTerm | CatalogTranslation;
type CatalogGet = <T extends InquiryCatalogRow>(
  entity: new () => T,
  where: Partial<NoInfer<T>>,
) => Promise<T | null>;

export async function validateInquiryLines(
  get: CatalogGet,
  production: boolean,
  items: InquiryLineInput[],
  lang: "ar" | "en",
  freeze: boolean,
) {
  const snapshots = [];
  for (const line of [...items].sort((a, b) => a.productId.localeCompare(b.productId))) {
    const p = await get(CatalogProduct, { id: line.productId });
    const tr = await get(CatalogTranslation, { productId: line.productId, locale: lang });
    const brand = p && (await get(CatalogTerm, { kind: "brand", id: p.brandKey }));
    const category = p && (await get(CatalogTerm, { kind: "category", id: p.categoryKey }));
    if (
      !p?.published ||
      (production && p.approvalScope !== "approved") ||
      !["approved", "development"].includes(p.approvalScope) ||
      !brand?.published ||
      !category?.published ||
      !tr?.published ||
      !tr.fields.name.published ||
      !tr.fields.name.value ||
      !tr.fields.description.published ||
      !tr.fields.description.value
    )
      throw new BadRequestException({ code: "INQUIRY_UNAVAILABLE" });
    let packageLabel: string | null = null;
    if (line.packageId) {
      const pack = await get(CatalogPackage, { id: line.packageId });
      if (
        !pack?.published ||
        pack.productId !== p.id ||
        !pack.amount ||
        !pack.unit ||
        !(lang === "ar" ? pack.sizeAr : pack.sizeEn)
      )
        throw new BadRequestException({ code: "INQUIRY_UNAVAILABLE" });
      if (
        line.unit !== "packages" ||
        !Number.isInteger(line.quantity) ||
        line.quantity! < 1 ||
        line.quantity! > 100000
      )
        throw new BadRequestException({ code: "INQUIRY_FIELDS" });
      packageLabel = [
        lang === "ar" ? pack.sizeAr : pack.sizeEn,
        pack.packagingPublished ? (lang === "ar" ? pack.packagingAr : pack.packagingEn) : null,
      ]
        .filter(Boolean)
        .join(" · ");
    } else if (line.quantity !== null && line.quantity !== undefined) {
      if (!["kg", "L"].includes(line.unit || "") || line.quantity <= 0 || line.quantity > 1000000)
        throw new BadRequestException({ code: "INQUIRY_FIELDS" });
    } else if (line.unit != null || (freeze && !line.requirements.trim()))
      throw new BadRequestException({ code: "INQUIRY_FIELDS" });
    snapshots.push({
      productId: line.productId,
      value: {
        name: tr.fields.name.value,
        description: tr.fields.description.value,
        package: packageLabel,
      },
    });
  }
  return snapshots;
}
