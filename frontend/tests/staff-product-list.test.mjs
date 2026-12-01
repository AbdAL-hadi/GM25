import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

async function load(file) {
  const source = await readFile(new URL(`../src/${file}`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
}
const { isSameStaffList } = await load("utils/staffListNavigation.ts");
const { editorialListFilters, productListLocation } = await load("utils/editorialListLocation.ts");

test("scroll preservation is limited to query changes within the two approved staff lists", () => {
  for (const list of ["/staff/products", "/staff/inquiries"]) {
    assert.equal(isSameStaffList(list, list), true);
    for (const destination of [
      "/staff",
      "/",
      "/staff/products/ghazal",
      "/staff/products/new",
      "/staff/categories",
      "/staff/inquiries/id",
    ])
      assert.equal(isSameStaffList(list, destination), false);
  }
  assert.equal(isSameStaffList("/staff/products", "/staff/inquiries"), false);
  assert.equal(isSameStaffList("/staff/inquiries", "/staff/products"), false);
  assert.equal(isSameStaffList("/staff/categories", "/staff/categories"), false);
});

test("product list keeps ID/slug search, status and ten-record pagination while retaining URL extras", () => {
  const search = "?lang=en&q=ghazal&status=review&page=2&pageSize=25&tag=a&tag=b&source=dashboard";
  const filters = editorialListFilters(search);
  assert.deepEqual(filters, { q: "ghazal", status: "review", page: 2, pageSize: 10 });
  const changed = new URL(
    productListLocation(search, { ...filters, q: "معرف", page: 1 }),
    "https://voic.example",
  );
  assert.equal(changed.pathname, "/staff/products");
  assert.equal(changed.searchParams.get("q"), "معرف");
  assert.equal(changed.searchParams.get("status"), "review");
  assert.equal(changed.searchParams.get("page"), "1");
  assert.equal(changed.searchParams.get("pageSize"), "25");
  assert.equal(changed.searchParams.get("lang"), "en");
  assert.equal(changed.searchParams.get("source"), "dashboard");
  assert.deepEqual(changed.searchParams.getAll("tag"), ["a", "b"]);
  const nextPage = new URL(
    productListLocation(changed.search, { ...editorialListFilters(changed.search), page: 2 }),
    changed.origin,
  );
  assert.equal(nextPage.searchParams.get("page"), "2");
  assert.equal(nextPage.searchParams.get("q"), "معرف");
  assert.deepEqual(editorialListFilters(""), { q: "", status: "", page: 1, pageSize: 10 });
});
