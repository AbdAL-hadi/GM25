import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import fs from "node:fs";

// Every API request, including mutations, is intercepted. No real CMS/session writes.
const pages = JSON.parse(
  fs.readFileSync(new URL("../../backend/data/pages-baseline.json", import.meta.url), "utf8"),
);
const initialBody = {
  id: "fixture-product",
  slug: "fixture-product",
  nameAr: "منتج اختبار معزول",
  nameEn: "Isolated fixture product",
  descriptionAr: "وصف اختبار",
  descriptionEn: "Fixture description",
  ingredientsAr: null,
  ingredientsEn: "Confirmed fixture ingredients",
  ingredientsApproved: false,
  brandKey: "fixture-brand",
  categoryKey: "cat-one",
  useKeys: ["use-two", "missing-use", "use-one"],
  displayUseKeys: ["use-one"],
  referenceOrder: 317,
  featuredOrder: 2,
  image: "/assets/a9248.png",
  packages: [
    {
      id: "saved-option",
      position: 7,
      sizeKey: "legacy.16",
      sizeAr: "16 كغم",
      sizeEn: "16 kg",
      amount: "16.000",
      unit: "kg",
      packagingAr: "عبوة PET",
      packagingEn: "PET container",
      packagingPublished: true,
      published: true,
    },
  ],
};
function record(body = structuredClone(initialBody), kind = "products") {
  return {
    key: `${kind}:${body.id}`,
    kind,
    id: body.id,
    slug: body.slug,
    version: 4,
    draftId: "draft-4",
    publishedId: "published-1",
    reviewId: null as string | null,
    approvalScope: "development",
    approvedBy: null,
    archived: false,
    draft: { id: "draft-4", number: 4, body },
    published: { id: "published-1", number: 1, body: structuredClone(body) },
    permissions: { canWrite: true, canPublish: false, productionWrites: false },
  };
}
async function fixtures(page: Page, administrator = false, writable = true) {
  let current = record(),
    conflict = false,
    taxonomyFailure = false,
    detailFailure = false,
    saveFailure = false,
    saveDelay = 0;
  const writes: any[] = [],
    published = structuredClone(current.published);
  const terms = {
    categories: [
      { id: "cat-one", ar: "تصنيف أول", en: "First category" },
      { id: "cat-two", ar: "تصنيف ثان", en: "Second category" },
    ],
    uses: [
      { id: "use-one", ar: "استخدام أول", en: "First use" },
      { id: "use-two", ar: "استخدام ثان", en: "Second use" },
    ],
  };
  const role = administrator ? "administrator" : "content_editor",
    permissions = { canWrite: writable, canPublish: administrator };
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url()),
      path = url.pathname,
      method = route.request().method();
    if (method === "POST") {
      expect(path).toMatch(/^\/api\/v1\/staff\/content\/products\/[^/]+\/actions$/);
      const input = route.request().postDataJSON();
      writes.push(structuredClone(input));
      await new Promise((resolve) => setTimeout(resolve, saveDelay));
      if (saveFailure) return route.fulfill({ status: 503, json: { code: "UNAVAILABLE" } });
      expect(route.request().headers()["x-csrf-token"]).toBe("fixture-only");
      if (conflict) {
        conflict = false;
        current.version++;
        current.draft.body.nameEn = "Newer server name";
        return route.fulfill({ status: 409, json: { code: "CONTENT_VERSION" } });
      }
      expect(input.version).toBe(input.action === "create" ? 0 : current.version);
      if (["save", "create"].includes(input.action)) {
        current.draft.body = structuredClone(input.body);
        current.id = input.body.id;
        current.slug = input.body.slug;
        current.reviewId = null;
      }
      if (input.action === "review") current.reviewId = current.draftId;
      if (input.action === "publish") {
        expect(administrator).toBe(true);
        expect(current.reviewId).toBe(current.draftId);
        current.published = structuredClone(current.draft);
        current.publishedId = current.draftId;
      }
      current.version++;
      return route.fulfill({ json: current });
    }
    expect(method).toBe("GET");
    let body: any;
    if (path === "/api/v1/auth/session")
      body = {
        user: {
          id: "isolated-editor",
          name: "Fixture",
          email: "editor@example.test",
          role,
          emailVerified: true,
        },
        csrfToken: "fixture-only",
        staffAuth: "complete",
        permissions: [
          "staff:access",
          "content:edit",
          ...(administrator ? ["staff:manage", "content:publish"] : []),
        ],
      };
    else if (path === "/api/v1/staff/access")
      body = {
        role,
        permissions: [
          "staff:access",
          "content:edit",
          ...(administrator ? ["content:publish"] : []),
        ],
      };
    else if (path.startsWith("/api/v1/content/"))
      body = pages.find((x: any) => x.id === path.split("/").at(-1));
    else if (path === "/api/v1/staff/content/metadata")
      body = {
        brands: [{ id: "fixture-brand", ar: "علامة اختبار", en: "Fixture brand" }],
        permissions,
      };
    else if (path === "/api/v1/staff/content/media")
      body = {
        items: [
          {
            id: "fixture-media",
            url: "/assets/a9248.png",
            source: "original",
            altAr: "صورة اختبار",
            altEn: "Fixture image",
            archived: false,
          },
        ],
        page: 1,
        totalPages: 1,
        total: 1,
        pageSize: 12,
      };
    else if (path.startsWith("/api/v1/staff/content/products/")) {
      if (detailFailure) return route.fulfill({ status: 503, json: { code: "UNAVAILABLE" } });
      body = current;
    } else if (/\/staff\/content\/(categories|uses)/.test(path)) {
      if (taxonomyFailure) return route.fulfill({ status: 503, json: { code: "UNAVAILABLE" } });
      const [, kind, id] = path.match(/\/content\/(categories|uses)(?:\/([^/]+))?/)!,
        rows = terms[kind as keyof typeof terms];
      body = id
        ? {
            ...record(),
            kind,
            id,
            archived: false,
            published: { body: rows.find((x) => x.id === id) },
          }
        : {
            items: rows.map((x) => ({ id: x.id })),
            page: 1,
            totalPages: 1,
            total: rows.length,
            pageSize: 50,
          };
    } else return route.fulfill({ status: 404, json: { code: "UNUSED_FIXTURE_ENDPOINT" } });
    return route.fulfill({ json: body });
  });
  return {
    writes,
    current: () => current,
    published,
    conflict: () => {
      conflict = true;
    },
    taxonomyFailure: () => {
      taxonomyFailure = true;
    },
    image: (value: string | null) => {
      current.draft.body.image = value as any;
    },
    saveFailure: (value: boolean) => {
      saveFailure = value;
    },
    saveDelay: (value: number) => {
      saveDelay = value;
    },
    detailFailure: (value: boolean) => {
      detailFailure = value;
    },
  };
}
const labels = (ar: boolean) => ({
  save: ar ? "حفظ المسودة" : "Save draft",
  name: ar ? "اسم المنتج — مطلوب للنشر" : "Product name — required for publication",
  preview: ar ? "معاينة المسودة" : "Preview draft",
  close: ar ? "إغلاق النافذة" : "Close dialog",
  imageChoose: ar ? "اختيار من مكتبة الوسائط" : "Choose from media library",
  removeImage: ar ? "إزالة الصورة من المسودة" : "Remove draft image",
});

for (const lang of ["ar", "en"])
  for (const width of [390, 1440]) {
    test(`${lang} ${width}: product sections, round trip, taxonomy, image, packages, preview`, async ({
      page,
    }) => {
      test.setTimeout(60000);
      await page.setViewportSize({ width, height: 900 });
      const f = await fixtures(page),
        ar = lang === "ar",
        l = labels(ar);
      await page.goto(`/staff/products/fixture-product?lang=${lang}`);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(
        `${ar ? "تعديل المنتج" : "Edit product"}: ${initialBody[ar ? "nameAr" : "nameEn"]}`,
      );
      await expect(page.locator(".product-advanced")).not.toHaveAttribute("open");
      await expect(
        page.getByRole("img", { name: ar ? "صورة المنتج المحددة" : "Selected product image" }),
      ).toBeVisible();
      await expect(page.locator(".product-selected-terms").nth(1)).toContainText("missing-use");
      await expect(page.locator(".product-selected-terms").first()).toContainText(
        ar ? "تصنيف أول" : "First category",
      );
      await page.getByRole("button", { name: l.save, exact: true }).click();
      await expect.poll(() => f.writes.length).toBe(1);
      expect(f.writes[0].body).toEqual(initialBody); // Every hidden value, order, null and flag survives.
      expect(f.current().published).toEqual(f.published);
      await page.getByRole("tab", { name: /English/ }).click();
      await page.getByLabel(l.name, { exact: true }).fill("Edited English name");
      await page.getByRole("tab", { name: /العربية/ }).focus();
      await page.keyboard.press("Home");
      await expect(page.getByLabel(l.name, { exact: true })).toHaveValue(initialBody.nameAr);
      await expect(page.getByLabel(l.name, { exact: true })).toHaveAttribute("dir", "rtl");
      await page.getByRole("tab", { name: /English/ }).click();
      await expect(page.getByLabel(l.name, { exact: true })).toHaveValue("Edited English name");
      await expect(page.getByLabel(l.name, { exact: true })).toHaveAttribute("dir", "ltr");
      const category = page.getByRole("group", {
        name: ar ? "التصنيف — مطلوب" : "Category — required",
        exact: true,
      });
      await category
        .getByLabel(ar ? "بحث في الخيارات" : "Search options")
        .fill(ar ? "ثان" : "Second");
      await category.getByRole("radio", { name: ar ? "تصنيف ثان" : "Second category" }).check();
      const uses = page.getByRole("group", {
        name: ar ? "استخدامات البحث" : "Filter uses",
        exact: true,
      });
      await uses.getByRole("checkbox", { name: ar ? "استخدام أول" : "First use" }).uncheck();
      await expect(
        page
          .getByRole("group", { name: ar ? "استخدامات العرض" : "Display uses", exact: true })
          .getByRole("checkbox", { name: ar ? "استخدام أول" : "First use" }),
      ).toBeChecked();
      await page
        .getByRole("button", {
          name: ar ? "استخدام نفس الاختيارات لكليهما" : "Use the same selections for both",
        })
        .click();
      await page
        .getByRole("dialog")
        .getByRole("button", {
          name: ar ? "نسخ اختيارات البحث للعرض" : "Copy filter uses to display uses",
        })
        .click();
      await page.getByRole("button", { name: l.removeImage }).click();
      await expect(page.locator(".product-image-empty")).toBeVisible();
      await page.getByRole("button", { name: l.imageChoose }).click();
      await page
        .getByRole("dialog")
        .getByRole("button", { name: ar ? "اختيار الصورة" : "Select image", exact: true })
        .click();
      expect(f.writes).toHaveLength(1); // Media dialog must never submit the editor form.
      await page
        .getByRole("button", { name: ar ? "إضافة عبوة" : "Add package", exact: true })
        .click();
      const packages = page.locator("article.product-package");
      await packages.nth(1).locator("summary").click();
      await packages
        .nth(1)
        .getByLabel(
          ar ? "الحجم بالعربية — مطلوب لنشر الحجم" : "Arabic size — required to publish size",
        )
        .fill("1 لتر");
      await packages
        .nth(1)
        .getByLabel(
          ar ? "الحجم بالإنجليزية — مطلوب لنشر الحجم" : "English size — required to publish size",
        )
        .fill("1 L");
      await packages
        .nth(1)
        .getByRole("button", { name: ar ? "تحريك لأعلى" : "Move up", exact: true })
        .click();
      await page.getByRole("button", { name: l.preview, exact: true }).click();
      await expect(page.getByRole("dialog")).toContainText(
        ar ? initialBody.nameAr : "Edited English name",
      );
      await expect(page.getByRole("dialog")).not.toContainText("sizeKey");
      await page.getByRole("button", { name: l.close }).click();
      await page.getByRole("button", { name: l.save, exact: true }).click();
      await expect.poll(() => f.writes.length).toBe(2);
      expect(f.writes[1].body.useKeys).toEqual(["use-two", "missing-use"]);
      expect(f.writes[1].body.displayUseKeys).toEqual(["use-two", "missing-use"]);
      expect(f.writes[1].body.packages[1]).toEqual({ ...initialBody.packages[0], position: 1 });
      expect(f.current().published).toEqual(f.published);
      expect(f.writes[1].body.packages[0].id).toMatch(/^option-[a-f0-9-]{36}$/);
      const axe = await new AxeBuilder({ page }).include(".staff-content").analyze();
      expect(axe.violations).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      await page.screenshot({ path: `.tmp/product-editor-${lang}-${width}.png`, fullPage: true });
    });
  }

test("new product, incomplete translations, quantity errors, remove and create", async ({
  page,
}) => {
  const f = await fixtures(page);
  await page.goto("/staff/products/new?lang=en");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Add product");
  await expect(page.getByRole("tab", { name: /العربية/ })).toContainText("incomplete");
  await page.getByLabel("Brand — required", { exact: true }).selectOption("fixture-brand");
  await page.getByRole("radio", { name: "First category" }).check();
  await page.getByRole("button", { name: "Add package", exact: true }).click();
  await page.getByRole("button", { name: "Remove package", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(page.locator("article.product-package")).toHaveCount(0);
  await page.getByRole("button", { name: "Add package", exact: true }).click();
  await page.locator("article.product-package summary").click();
  await page.getByLabel("Amount — optional with unit", { exact: true }).fill("5");
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("amount and unit together");
  expect(f.writes).toHaveLength(0);
  await page.getByLabel("Unit — with amount", { exact: true }).selectOption("L");
  await page
    .getByLabel("Product name — required for publication", { exact: true })
    .fill("New fixture");
  await page.getByLabel("Product name — required for publication", { exact: true }).press("Enter");
  await expect.poll(() => f.writes.length).toBe(1);
  expect(f.writes[0].action).toBe("create");
  expect(f.writes[0].body.id).toMatch(/^product-[a-f0-9-]{36}$/);
  expect(f.writes[0].body.nameAr).toBe("");
  expect(f.writes[0].body.packages[0].amount).toBe("5");
  await expect(page).toHaveURL(new RegExp(`/staff/products/${f.writes[0].body.id}\\?lang=en`));
});

test("unsaved navigation cancel/confirm and browser back restoration", async ({ page }) => {
  await fixtures(page);
  await page.goto("/staff/products?lang=en");
  // Build an in-app history entry without touching any real list API.
  await page.evaluate(() => {
    history.pushState({ voicPosition: 1 }, "", "/staff/products/fixture-product?lang=en");
    dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
  });
  await page
    .getByLabel("Product name — required for publication", { exact: true })
    .fill("Unsaved local name");
  page.once("dialog", (d) => d.dismiss());
  await page.getByRole("button", { name: "Log out", exact: true }).click();
  await expect(
    page.getByLabel("Product name — required for publication", { exact: true }),
  ).toHaveValue("Unsaved local name");
  page.once("dialog", (d) => d.dismiss());
  await page.reload({ timeout: 1500 }).catch(() => null);
  await expect(
    page.getByLabel("Product name — required for publication", { exact: true }),
  ).toHaveValue("Unsaved local name");
  page.once("dialog", (d) => d.dismiss());
  await page.getByRole("link", { name: "Staff dashboard", exact: true }).click();
  await expect(page).toHaveURL(/fixture-product/);
  page.once("dialog", (d) => d.dismiss());
  await page.goBack();
  await expect(page).toHaveURL(/fixture-product/);
  await expect(
    page.getByLabel("Product name — required for publication", { exact: true }),
  ).toHaveValue("Unsaved local name");
  page.once("dialog", (d) => d.accept());
  await page.goBack();
  await expect(page).toHaveURL(/\/staff\/products\?lang=en$/);
  await page.goForward();
  await expect(
    page.getByLabel("Product name — required for publication", { exact: true }),
  ).toHaveValue(initialBody.nameEn);
});

test("conflict comparison keeps input until explicit resolution; saved package retained", async ({
  page,
}) => {
  const f = await fixtures(page);
  f.conflict();
  await page.goto("/staff/products/fixture-product?lang=en");
  await page
    .getByLabel("Product name — required for publication", { exact: true })
    .fill("My conflicting edit");
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect(page.getByRole("alert").first()).toContainText("input");
  await expect(
    page.getByLabel("Product name — required for publication", { exact: true }),
  ).toHaveValue("My conflicting edit");
  await page
    .getByRole("button", { name: "Refresh and compare, keeping input", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toContainText("Newer server name");
  await page.getByRole("button", { name: "Close dialog" }).click();
  await expect(page.getByRole("button", { name: "Save draft", exact: true })).toBeDisabled();
  await page
    .getByRole("button", { name: "Refresh and compare, keeping input", exact: true })
    .click();
  await page
    .getByRole("button", {
      name: "I reviewed the comparison; keep my input for saving",
      exact: true,
    })
    .click();
  await page.getByRole("button", { name: "Hide size after publication", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Confirm", exact: true }).click();
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect.poll(() => f.writes.length).toBe(2);
  expect(f.writes[1].version).toBe(5);
  expect(f.writes[1].body.nameEn).toBe("My conflicting edit");
  expect(f.writes[1].body.packages[0]).toEqual({ ...initialBody.packages[0], published: false });
  expect(f.current().published).toEqual(f.published);
  await expect(page.getByRole("button", { name: "Approve and publish", exact: true })).toHaveCount(
    0,
  );
  await page.getByRole("button", { name: "Request review", exact: true }).click();
  await expect.poll(() => f.writes.length).toBe(3);
  expect(f.writes[2].action).toBe("review");
});

test("administrator review/publish remains explicit and write-disabled staff cannot save", async ({
  page,
}) => {
  const f = await fixtures(page, true);
  await page.goto("/staff/products/fixture-product?lang=en");
  await expect(
    page.getByRole("button", { name: "Approve and publish", exact: true }),
  ).toBeDisabled();
  await page.getByText("Unpublish and archive", { exact: true }).click();
  await page.getByRole("button", { name: "Unpublish", exact: true }).click();
  expect(f.writes).toHaveLength(0);
  await page.getByRole("button", { name: "Close dialog" }).click();
  await page.getByRole("button", { name: "Archive", exact: true }).click();
  expect(f.writes).toHaveLength(0);
  await page.getByRole("button", { name: "Close dialog" }).click();
  await page.getByRole("button", { name: "Request review", exact: true }).click();
  await expect.poll(() => f.writes.length).toBe(1);
  await page.getByRole("button", { name: "Approve and publish", exact: true }).click();
  expect(f.writes).toHaveLength(1);
  await expect(page.getByRole("dialog").getByRole("checkbox")).not.toBeChecked();
  await page.getByRole("button", { name: "Confirm action", exact: true }).click();
  await expect.poll(() => f.writes.length).toBe(2);
  expect(f.writes[1]).toMatchObject({ action: "publish", approveForProduction: false });
  await page.unroute("**/api/v1/**");
  const blocked = await fixtures(page, false, false);
  await page.reload();
  await expect(page.getByRole("button", { name: "Save draft", exact: true })).toBeDisabled();
  await expect(
    page.getByLabel("Product name — required for publication", { exact: true }),
  ).toBeDisabled();
  expect(blocked.writes).toHaveLength(0);
});

test("taxonomy failure is explicit and keeps unavailable references", async ({ page }) => {
  const f = await fixtures(page);
  f.taxonomyFailure();
  await page.goto("/staff/products/fixture-product?lang=en");
  await expect(page.getByRole("alert").first()).toBeVisible();
  await expect(page.locator(".product-selected-terms")).toContainText([
    "cat-one",
    "use-two",
    "use-one",
  ]);
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect.poll(() => f.writes.length).toBe(1);
  expect(f.writes[0].body).toEqual(initialBody);
});

test("site language and history retain edits; missing image, failed/slow save and retry", async ({
  page,
}) => {
  const f = await fixtures(page);
  f.image("/assets/catalog/editor-fixture-missing.png");
  await page.route("**/assets/catalog/editor-fixture-missing.png", (route) =>
    route.fulfill({ status: 404 }),
  );
  await page.goto("/staff/products/fixture-product?lang=en&tag=retained");
  await expect(page.locator(".product-image-empty")).toHaveText(
    "The selected image could not be displayed.",
  );
  await page
    .getByLabel("Product name — required for publication", { exact: true })
    .fill("Still unsaved");
  await page.locator(".language-select select").selectOption("ar");
  await expect(page.getByLabel("اسم المنتج — مطلوب للنشر", { exact: true })).toHaveValue(
    "Still unsaved",
  );
  await expect(page).toHaveURL(/tag=retained/);
  await page.goBack();
  await expect(
    page.getByLabel("Product name — required for publication", { exact: true }),
  ).toHaveValue("Still unsaved");
  f.saveFailure(true);
  f.saveDelay(750);
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect(page.getByRole("button", { name: "Saving…", exact: true })).toBeDisabled();
  await expect(
    page.getByLabel("Product name — required for publication", { exact: true }),
  ).toBeDisabled();
  await expect(page.getByRole("alert").first()).toBeVisible();
  await expect(
    page.getByLabel("Product name — required for publication", { exact: true }),
  ).toHaveValue("Still unsaved");
  f.saveFailure(false);
  f.saveDelay(0);
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect.poll(() => f.writes.length).toBe(2);
  expect(f.writes[0].key).toBe(f.writes[1].key);
  expect(f.current().draft.body.nameEn).toBe("Still unsaved");
  expect(f.current().published).toEqual(f.published);
});

test("failed detail refresh retains the mounted editor and all unsaved values", async ({
  page,
}) => {
  const f = await fixtures(page);
  await page.goto("/staff/products/fixture-product?lang=en");
  await page
    .getByLabel("Product name — required for publication", { exact: true })
    .fill("Retain this through a read error");
  f.detailFailure(true);
  await page
    .getByRole("button", { name: "Refresh and compare, keeping input", exact: true })
    .click();
  await expect(page.getByRole("alert").first()).toContainText("input is retained");
  await expect(
    page.getByLabel("Product name — required for publication", { exact: true }),
  ).toHaveValue("Retain this through a read error");
  f.detailFailure(false);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(
    page.getByLabel("Product name — required for publication", { exact: true }),
  ).toHaveValue("Retain this through a read error");
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect.poll(() => f.writes.length).toBe(1);
  expect(f.writes[0].body).toEqual({ ...initialBody, nameEn: "Retain this through a read error" });
});
