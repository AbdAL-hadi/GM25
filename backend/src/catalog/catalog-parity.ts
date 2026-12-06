import { isDeepStrictEqual } from "node:util";
import type { CatalogSnapshot } from "./catalog-reader.js";
import { parseCatalogQuery } from "./catalog.query.js";
import { CatalogService } from "./catalog.service.js";

export async function compareCatalogReaders(mysql: CatalogSnapshot, mongo: CatalogSnapshot) {
  const fromMySql = new CatalogService({ read: async () => mysql });
  const fromMongo = new CatalogService({ read: async () => mongo });
  const differences: string[] = [];
  let checks = 0;
  const verify = (label: string, left: unknown, right: unknown) => {
    checks++;
    if (!isDeepStrictEqual(left, right)) differences.push(label);
  };
  const outcome = async (
    reader: CatalogService,
    run: (reader: CatalogService) => Promise<unknown>,
  ) => {
    try {
      return { value: await run(reader) };
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "getStatus" in error &&
        typeof error.getStatus === "function"
      )
        return { status: error.getStatus() as number };
      throw error;
    }
  };
  const compare = async (label: string, run: (reader: CatalogService) => Promise<unknown>) => {
    const [left, right] = await Promise.all([outcome(fromMySql, run), outcome(fromMongo, run)]);
    verify(label, left, right);
  };

  const byKey = <T>(rows: T[], key: (row: T) => string) =>
    new Map(rows.map((row) => [key(row), row]));
  const publicProducts = (rows: CatalogSnapshot["rows"]) => rows.map((row) => {
    const copy = { ...row };
    delete (copy as { privateNotes?: unknown }).privateNotes;
    return copy;
  });
  verify(
    "published products",
    byKey(publicProducts(mysql.rows), (row) => row.id),
    byKey(publicProducts(mongo.rows), (row) => row.id),
  );
  verify(
    "published terms",
    byKey(mysql.terms, (row) => `${row.kind}:${row.id}`),
    byKey(mongo.terms, (row) => `${row.kind}:${row.id}`),
  );
  verify(
    "published packages",
    byKey(mysql.packages, (row) => row.id),
    byKey(mongo.packages, (row) => row.id),
  );
  // MySQL fetches all published translations. MongoDB reads translations embedded in selected products.
  const translations = (view: CatalogSnapshot) => {
    const ids = new Set(view.rows.map(({ id }) => id));
    return new Map(
      view.translations
        .filter(({ productId }) => ids.has(productId))
        .map((row) => [`${row.productId}:${row.locale}`, row]),
    );
  };
  verify("published translations", translations(mysql), translations(mongo));

  for (const lang of ["ar", "en"] as const) {
    const query = (raw: Record<string, string> = {}) =>
      parseCatalogQuery({ lang, ...raw }, [
        "lang",
        "q",
        "page",
        "pageSize",
        "sort",
        "category",
        "brand",
        "usage",
        "use",
        "size",
      ]);
    const publicList = await fromMySql.list(query({ pageSize: "50" }));
    const missingId = "catalog-rehearsal-missing-product";
    const scenarios: [string, Record<string, string>][] = [
      ["default", {}],
      ["unmatched search", { q: "voic-catalog-rehearsal-unmatched" }],
      ["invalid page", { page: "10000" }],
      ["invalid filter", { brand: "voic-catalog-rehearsal-invalid-filter" }],
    ];
    for (const sort of ["asc", "desc", "reference"]) {
      for (let page = 1; page <= Math.max(2, Math.ceil(publicList.total / 3)); page++)
        scenarios.push([`sort ${sort} page ${page}`, { sort, page: String(page), pageSize: "3" }]);
    }
    const filters = await fromMySql.filters(query());
    for (const group of filters.groups)
      for (const choice of group.choices) {
        scenarios.push([`${group.key} key ${choice.value}`, { [group.key]: choice.value }]);
        scenarios.push([`${group.key} label ${choice.value}`, { [group.key]: choice.label }]);
      }
    for (const use of filters.recommendationUses)
      scenarios.push([`use ${use.value}`, { use: use.value }]);
    for (const item of publicList.items) {
      const search = (lang === "ar" ? item.name : item.englishName).trim().split(/\s+/)[0];
      if (search) scenarios.push([`product search ${item.id}`, { q: search }]);
      await compare(`${lang} details ${item.id}`, (reader) => reader.detail(item.id, lang));
      await compare(`${lang} slug ${item.slug}`, (reader) => reader.detail(item.slug, lang));
      await compare(`${lang} related ${item.id}`, (reader) => reader.related(item.id, lang));
    }
    for (const [label, raw] of scenarios) {
      const parsed = query(raw);
      await compare(`${lang} list ${label}`, (reader) => reader.list(parsed));
      await compare(`${lang} filters ${label}`, (reader) => reader.filters(parsed));
    }
    await compare(`${lang} featured`, (reader) => reader.featured(lang));
    await compare(`${lang} lookup`, (reader) =>
      reader.lookup([missingId, ...publicList.items.map(({ id }) => id)], lang),
    );
    await compare(`${lang} missing detail`, (reader) => reader.detail(missingId, lang));
    await compare(`${lang} missing related`, (reader) => reader.related(missingId, lang));
  }
  return { checks, differences };
}
