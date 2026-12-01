export function isSameStaffList(current: string, next: string) {
  return ["/staff/inquiries", "/staff/products"].includes(current) && current === next;
}
