import type { EditorialFilters } from "../services/editorial";

export function editorialListFilters(search: string): EditorialFilters {
  const params = new URLSearchParams(search);
  return {
    q: params.get("q") || "",
    status: params.get("status") || "",
    page: Number(params.get("page") || 1),
    pageSize: 10,
  };
}

export function productListLocation(search: string, filters: EditorialFilters) {
  const params = new URLSearchParams(search);
  params.set("q", filters.q);
  params.set("status", filters.status);
  params.set("page", String(filters.page));
  return `/staff/products?${params}`;
}
