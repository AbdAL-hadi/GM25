import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

async function load(file, dependencies = {}) {
  const source = await readFile(new URL(`../src/${file}`, import.meta.url), "utf8");
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  new Function("require", "module", "exports", js)(
    (name) => {
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
    module,
    module.exports,
  );
  return module.exports;
}
const i18n = await load("i18n.ts");
const { inquiryResultCount } = await load("utils/inquiryLabels.ts", { "../i18n": i18n });
const { staffInquiryFilters, staffInquiryLocation } = await load("utils/staffInquiryLocation.ts");

test("inquiry counts use English singular/plural and all Arabic cardinal forms", () => {
  for (const [count, english, arabic] of [
    [0, "0 results", "لا توجد نتائج"],
    [1, "1 result", "نتيجة واحدة"],
    [2, "2 results", "نتيجتان"],
    [3, "3 results", "٣ نتائج"],
    [10, "10 results", "١٠ نتائج"],
    [11, "11 results", "١١ نتيجة"],
    [99, "99 results", "٩٩ نتيجة"],
    [100, "100 results", "١٠٠ نتيجة"],
    [102, "102 results", "١٠٢ نتيجة"],
    [103, "103 results", "١٠٣ نتائج"],
  ]) {
    assert.equal(inquiryResultCount(count, "en"), english);
    assert.equal(inquiryResultCount(count, "ar"), arabic);
  }
});

test("list URL edits preserve unrelated repeated parameters and reset only the intended filters", () => {
  const original =
    "?lang=en&q=old&status=closed&destination=Nablus&sort=asc&page=4&pageSize=2&tag=a&tag=b";
  const filters = staffInquiryFilters(original);
  const updated = new URL(
    staffInquiryLocation({ ...filters, q: "VOIC-١", page: 1 }, original),
    "https://example.test",
  );
  assert.equal(updated.pathname, "/staff/inquiries");
  assert.equal(updated.searchParams.get("q"), "VOIC-١");
  assert.equal(updated.searchParams.get("lang"), "en");
  assert.equal(updated.searchParams.get("status"), "closed");
  assert.equal(updated.searchParams.get("destination"), "Nablus");
  assert.equal(updated.searchParams.get("page"), "1");
  assert.equal(updated.searchParams.get("pageSize"), "2");
  assert.deepEqual(updated.searchParams.getAll("tag"), ["a", "b"]);
  const cleared = new URL(staffInquiryLocation(staffInquiryFilters(""), original), updated.origin);
  assert.deepEqual(staffInquiryFilters(cleared.search), staffInquiryFilters(""));
  assert.equal(cleared.searchParams.get("lang"), "en");
  assert.deepEqual(cleared.searchParams.getAll("tag"), ["a", "b"]);
  for (const key of ["q", "status", "destination"])
    assert.equal(cleared.searchParams.has(key), false);
});
