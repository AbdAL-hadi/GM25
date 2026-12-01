import type { StaffFilters } from "../services/staffInquiries";
export function staffInquiryFilters(search: string): StaffFilters {
  const p = new URLSearchParams(search);
  return {
    q: p.get("q") || "",
    status: p.get("status") || "",
    destination: p.get("destination") || "",
    sort: p.get("sort") || "desc",
    page: Number(p.get("page") || 1),
    pageSize: Number(p.get("pageSize") || 10),
  };
}
export function staffInquiryLocation(filters: StaffFilters, search = "") {
  const params = new URLSearchParams(search);
  for (const [key, value] of Object.entries(filters)) {
    if (value === "") params.delete(key);
    else params.set(key, String(value));
  }
  return `/staff/inquiries?${params}`;
}
