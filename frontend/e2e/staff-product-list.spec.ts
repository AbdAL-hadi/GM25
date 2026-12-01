import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import fs from "node:fs";
import type { EditorialRecord, EditorialList } from "../src/services/editorial";

// All private reads are browser-local fixtures; no real session or database write.
const catalog = JSON.parse(
  fs.readFileSync(new URL("../../backend/data/catalog-baseline.json", import.meta.url), "utf8"),
);
const pages: { id: string }[] = JSON.parse(
  fs.readFileSync(new URL("../../backend/data/pages-baseline.json", import.meta.url), "utf8"),
);
const uploadId = "00000000-0000-4000-8000-000000000001";
const drafts: EditorialRecord[] = catalog.map((p: any, index: number) => {
  const body = {
    id: p.id,
    slug: p.slug,
    nameAr: p.name,
    nameEn: p.englishName,
    image: p.image || null,
    descriptionAr: p.description,
    descriptionEn: p.descriptionEn,
    ingredientsAr: null,
    ingredientsEn: null,
    ingredientsApproved: false,
    brandKey: "al-ghazal",
    categoryKey: p.categoryKey,
    useKeys: p.useKeys,
    displayUseKeys: [],
    referenceOrder: index,
    featuredOrder: null,
    packages: [],
  };
  // Isolated incomplete/broken/private draft cases; retain real packshot pixels.
  if (index === 1) {
    body.nameAr = "";
    body.nameEn = "";
  }
  if (index === 2) body.image = "/assets/catalog/missing-packshot.png";
  if (index === 3) body.image = `/api/v1/media/${uploadId}.webp`;
  return {
    key: `products:${p.id}`,
    kind: "products",
    id: p.id,
    slug: p.slug,
    version: 9,
    draftId: `draft-${p.id}`,
    publishedId: index ? `published-${p.id}` : null,
    reviewId: index === 1 ? `draft-${p.id}` : null,
    approvalScope: "development",
    approvedBy: null,
    archived: index === 3,
    draft: { id: `draft-${p.id}`, number: 3, body },
    published: index
      ? {
          id: `published-${p.id}`,
          number: 1,
          body: { ...body, nameAr: "اسم منشور مختلف", nameEn: "Different published name" },
        }
      : null,
    permissions: { canWrite: false, canPublish: false, productionWrites: false },
  };
});
const summaries: EditorialList["items"] = drafts.map((d, index) => ({
  id: d.id,
  slug: d.slug,
  version: d.version,
  archived: d.archived,
  published: !!d.published,
  review: !!d.reviewId,
  changed: index !== 2,
  updatedAt: "2026-12-01T08:00:00.000Z",
}));

async function fixtures(page: Page) {
  const listReads: URL[] = [],
    detailReads: string[] = [];
  let delay = 0,
    fail = false,
    detailFailure = "";
  const delayedSearches = new Map<string, number>(),
    delayedDetails = new Map<string, number>();
  await page.route("**/assets/catalog/missing-packshot.png", (route) =>
    route.fulfill({ status: 404 }),
  );
  await page.route("**/api/v1/**", async (route) => {
    expect(route.request().method()).toBe("GET");
    const url = new URL(route.request().url()),
      p = url.searchParams;
    let body: unknown;
    if (url.pathname === "/api/v1/auth/session") {
      body = {
        user: {
          id: "isolated-editor",
          name: "Fixture editor",
          email: "editor@example.test",
          role: "content_editor",
          emailVerified: true,
        },
        csrfToken: "fixture-only",
        sessionExpired: false,
        staffAuth: "complete",
        permissions: ["staff:access", "content:edit"],
      };
    } else if (url.pathname === "/api/v1/staff/access") {
      body = { role: "content_editor", permissions: ["staff:access", "content:edit"] };
    } else if (url.pathname.startsWith("/api/v1/content/")) {
      body = pages.find((row) => row.id === url.pathname.split("/").at(-1));
    } else if (url.pathname === `/api/v1/staff/content/media/${uploadId}/preview`) {
      return route.fulfill({ path: "public/assets/a9248.png" });
    } else if (url.pathname === "/api/v1/staff/content/metadata") {
      body = { brands: [], permissions: { canWrite: false, canPublish: false } };
    } else if (url.pathname === "/api/v1/staff/content/products") {
      expect([...p.keys()].sort()).toEqual(["page", "pageSize", "q", "status"]);
      listReads.push(url);
      const failed = fail;
      await new Promise((resolve) =>
        setTimeout(resolve, delayedSearches.get(p.get("q") || "") ?? delay),
      );
      if (failed) return route.fulfill({ status: 503, json: { code: "UNAVAILABLE" } });
      const items = summaries.filter((row) => {
        const status = p.get("status");
        return (
          (!p.get("q") || `${row.id} ${row.slug}`.includes(p.get("q")!)) &&
          (!status ||
            (status === "archived" && row.archived) ||
            (status === "review" && row.review) ||
            (status === "published" && row.published) ||
            (status === "draft" && row.changed))
        );
      });
      const current = Number(p.get("page") || 1),
        size = Number(p.get("pageSize") || 10);
      body = {
        items: items.slice((current - 1) * size, current * size),
        page: current,
        pageSize: size,
        total: items.length,
        totalPages: Math.max(1, Math.ceil(items.length / size)),
      };
    } else if (url.pathname.startsWith("/api/v1/staff/content/products/")) {
      const id = decodeURIComponent(url.pathname.split("/").at(-1)!);
      detailReads.push(id);
      const failed = detailFailure === id;
      const snapshot = structuredClone(drafts.find((row) => row.id === id));
      await new Promise((resolve) => setTimeout(resolve, delayedDetails.get(id) || 0));
      if (failed) return route.fulfill({ status: 503, json: { code: "UNAVAILABLE" } });
      body = snapshot;
    } else {
      return route.fulfill({ status: 404, json: { code: "UNUSED_TEST_ENDPOINT" } });
    }
    await route.fulfill({ json: body });
  });
  return {
    listReads,
    detailReads,
    delayedSearches,
    delayedDetails,
    delay: (value: number) => {
      delay = value;
    },
    fail: (value: boolean) => {
      fail = value;
    },
    detailFailure: (value: string) => {
      detailFailure = value;
    },
  };
}

async function position(page: Page) {
  await page
    .locator(".staff-product-toolbar")
    .evaluate((el) =>
      scrollTo({ top: el.getBoundingClientRect().top + scrollY - 180, behavior: "instant" }),
    );
  expect(await page.evaluate(() => scrollY)).toBeGreaterThan(30);
}
async function settled(page: Page) {
  await expect(page.locator(".staff-product-results")).toHaveAttribute("aria-busy", "false");
  await expect(page.locator('.staff-product-identity[aria-busy="true"]')).toHaveCount(0);
}
async function preserved(page: Page, action: () => Promise<unknown>, loading = true) {
  const documentStart = await page.evaluate(() => performance.timeOrigin);
  const initialY = await page.evaluate(() => scrollY);
  await page.evaluate(() => {
    (window as any).__listPointerY = null;
    const capture = () => {
      (window as any).__listPointerY = scrollY;
    };
    (window as any).__listPointerCapture = capture;
    document.addEventListener("pointerdown", capture, { once: true });
  });
  const height = await page
    .locator(".staff-product-results")
    .evaluate((el) => el.getBoundingClientRect().height);
  await action();
  // Playwright may scroll a control into view before pointerdown. Measure the
  // activation itself; Enter continues to use the pre-keypress position.
  const y = await page.evaluate((initialY) => {
    const y = (window as any).__listPointerY ?? initialY;
    document.removeEventListener("pointerdown", (window as any).__listPointerCapture);
    delete (window as any).__listPointerCapture;
    delete (window as any).__listPointerY;
    return y as number;
  }, initialY);
  if (loading) {
    await expect(page.locator(".staff-product-results")).toHaveAttribute("aria-busy", "true");
    expect(await page.evaluate(() => scrollY)).toBe(y);
    expect(
      await page
        .locator(".staff-product-results")
        .evaluate((el) => el.getBoundingClientRect().height),
    ).toBeGreaterThanOrEqual(height);
  }
  await settled(page);
  expect(
    await page.evaluate(() => performance.timeOrigin),
    "List updates must retain the same document",
  ).toBe(documentStart);
  const expected = await page.evaluate(
    (y) => Math.min(y, Math.max(0, document.documentElement.scrollHeight - innerHeight)),
    y,
  );
  const actual = await page.evaluate(() => scrollY);
  expect(actual).toBeGreaterThanOrEqual(expected);
  expect(actual).toBeLessThanOrEqual(y);
}

for (const lang of ["ar", "en"] as const)
  for (const width of [320, 390, 1440]) {
    test(`${lang} ${width}px: product identities, filters, history, focus and scroll`, async ({
      page,
    }, testInfo) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.setViewportSize({ width, height: 1000 });
      const api = await fixtures(page);
      const t = (ar: string, en: string) => (lang === "ar" ? ar : en);
      const search = page.getByLabel(t("ابحث بالمعرف أو الرابط", "Search ID or slug"));
      const state = page.getByLabel(t("حالة التحرير", "Editorial state"));
      const apply = page.getByRole("button", { name: t("تطبيق", "Apply"), exact: true });
      const refresh = page.getByRole("button", { name: t("تحديث", "Refresh"), exact: true });
      const rows = page.locator(".staff-product-results tbody tr");
      await page.goto(`/staff/products?lang=${lang}&page=2&source=dashboard&tag=a&tag=b`);
      await settled(page);
      await expect(page.locator("footer")).toBeVisible();
      await expect(rows).toHaveCount(1);
      await expect(rows).toContainText("sun-gold-sunflower-oil");
      await expect(rows.locator(".staff-product-thumbnail")).toHaveText(
        t("لا توجد صورة", "No image"),
      );
      await expect(rows.locator("img")).toHaveCount(0);
      expect([...new Set(api.detailReads)]).toEqual(["sun-gold-sunflower-oil"]);
      await expect(rows).toContainText(t("مراجعة المسودة", "draft revision"));
      await expect(rows.locator("td").nth(1)).toHaveText("9");
      await expect(rows.locator("small")).toContainText("3");
      await page.evaluate(() => document.fonts.ready);
      api.delay(450);

      // Starting on page 2, Apply resets page and retains other URL parameters.
      await search.fill("ghazal");
      await position(page);
      await preserved(page, () => apply.click());
      await expect(apply).toBeFocused();
      await expect(rows).toHaveCount(3);
      const matchedUrl = page.url();
      expect(new URL(matchedUrl).searchParams.get("page")).toBe("1");
      expect(new URL(matchedUrl).searchParams.getAll("tag")).toEqual(["a", "b"]);
      expect(new URL(matchedUrl).searchParams.get("source")).toBe("dashboard");
      expect(new URL(matchedUrl).searchParams.get("lang")).toBe(lang === "en" ? "en" : null);
      const first = rows.first();
      await expect(first.locator(".staff-product-link")).toHaveText(
        new RegExp(`${lang === "ar" ? catalog[0].name : catalog[0].englishName}.*ghazal-butter`),
      );
      await expect(first.locator("img")).toHaveAttribute("src", catalog[0].image);
      await expect
        .poll(() => first.locator("img").evaluate((el: HTMLImageElement) => el.naturalWidth))
        .toBeGreaterThan(0);
      await expect(page.getByText("Different published name", { exact: true })).toHaveCount(0);
      const privateImage = rows
        .filter({
          has: page.locator(
            'a[href="/staff/products/ghazal"], a[href="/staff/products/ghazal?lang=en"]',
          ),
        })
        .locator("img");
      await expect(privateImage).toHaveAttribute(
        "src",
        new RegExp(`/staff/content/media/${uploadId}/preview$`),
      );
      await expect(privateImage).toHaveAttribute("crossorigin", "use-credentials");
      await expect
        .poll(() => privateImage.evaluate((el: HTMLImageElement) => el.naturalWidth))
        .toBeGreaterThan(0);

      // Enter is a native form submission, including no-result ID/slug searches.
      await search.fill("not-an-id");
      await position(page);
      const matchedY = await page.evaluate(() => scrollY);
      await preserved(page, () => search.press("Enter"));
      await expect(search).toBeFocused();
      await expect(rows).toHaveCount(0);
      await expect(page.locator(".staff-product-results")).toContainText(
        t("لا توجد سجلات تطابق البحث.", "No records match this search."),
      );
      const emptyUrl = page.url();
      await page.evaluate(() => scrollBy({ top: 25, behavior: "instant" }));
      const emptyHistoryY = await page.evaluate(() => scrollY);
      await page.goBack();
      await settled(page);
      await expect.poll(() => page.evaluate(() => scrollY)).toBe(matchedY);
      expect(page.url()).toBe(matchedUrl);
      await expect(search).toHaveValue("ghazal");
      await page.evaluate(() => scrollBy({ top: 20, behavior: "instant" }));
      await page.goForward();
      await settled(page);
      await expect.poll(() => page.evaluate(() => scrollY)).toBe(emptyHistoryY);
      expect(page.url()).toBe(emptyUrl);
      await expect(search).toHaveValue("not-an-id");

      await search.fill("");
      await position(page);
      await preserved(page, () => search.press("Enter"));
      await expect(rows).toHaveCount(10);
      const missingTranslation = rows.filter({ hasText: "nabateen" });
      await expect(missingTranslation).toContainText(
        t("الاسم العربي غير متاح", "English name unavailable"),
      );
      const broken = rows.filter({ hasText: "kawakeb" });
      await expect(broken.locator(".staff-product-thumbnail")).toHaveText(
        t("الصورة غير متاحة", "Image unavailable"),
      );
      await expect(broken.locator("img")).toHaveCount(0);
      for (const image of await rows.locator("img").all())
        await expect
          .poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth))
          .toBeGreaterThan(0);

      for (const status of ["draft", "review", "published", "archived"]) {
        await state.selectOption(status);
        await position(page);
        await preserved(page, () => apply.click());
        expect(new URL(page.url()).searchParams.get("status")).toBe(status);
        expect(new URL(page.url()).searchParams.get("page")).toBe("1");
        expect(await rows.count()).toBeGreaterThan(0);
      }
      await state.selectOption("");
      await position(page);
      await preserved(page, () => apply.click());
      await position(page);
      const reads = api.listReads.length;
      await preserved(page, () => refresh.click());
      expect(api.listReads.length).toBeGreaterThan(reads);
      await expect(refresh).toBeFocused();
      api.fail(true);
      await preserved(page, () => refresh.click());
      await expect(page.locator(".staff-product-results [role=alert]")).toBeVisible();
      await expect(rows).toHaveCount(0);
      api.fail(false);
      await preserved(page, () => refresh.click());
      await expect(rows).toHaveCount(10);

      await position(page);
      await apply.focus();
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await expect(apply).toBeFocused();
      expect(await apply.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("solid");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      const actionBoxes = await page
        .locator(".staff-product-actions .button")
        .evaluateAll((buttons) =>
          buttons.map((b) => {
            const r = b.getBoundingClientRect();
            return {
              x: r.x,
              y: r.y,
              right: r.right,
              bottom: r.bottom,
              overflow: b.scrollWidth > b.clientWidth + 1,
            };
          }),
        );
      for (const box of actionBoxes) {
        expect(box.overflow).toBe(false);
        expect(box.x).toBeGreaterThanOrEqual(6);
        expect(box.right).toBeLessThanOrEqual(width - 6);
      }
      const [a, b] = actionBoxes;
      expect(
        a.right + 6 <= b.x - 6 ||
          b.right + 6 <= a.x - 6 ||
          a.bottom + 6 <= b.y - 6 ||
          b.bottom + 6 <= a.y - 6,
      ).toBe(true);
      const axe = await new AxeBuilder({ page })
        .include(".staff-product-toolbar")
        .include(".staff-product-results")
        .analyze();
      expect(axe.violations).toEqual([]);
      await page.screenshot({
        path: testInfo.outputPath(`products-${lang}-${width}.png`),
        fullPage: true,
      });

      await rows.first().locator(".staff-product-link").click();
      await expect(page).toHaveURL(new RegExp(`/staff/products/ghazal-butter`));
      await expect(page.locator(".editor-state")).toBeVisible();
      await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
      await expect(page.locator("h1")).toBeFocused();
      await expect(
        page.getByLabel(t("اسم المنتج — مطلوب للنشر", "Product name — required for publication"), {
          exact: true,
        }),
      ).toHaveValue(lang === "ar" ? catalog[0].name : catalog[0].englishName);
      await page.goBack();
      await settled(page);
      await expect(rows).toHaveCount(10);
      await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
      await page.goForward();
      await expect(page.locator(".editor-state")).toBeVisible();
      await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
      expect(errors).toEqual([]);
    });
  }

for (const lang of ["ar", "en"] as const) {
  test(`${lang} mobile: keyboard table scrolling and pagination reveal current results`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const api = await fixtures(page);
    await page.goto(`/staff/products?lang=${lang}&tag=a&tag=b`);
    await settled(page);
    const region = page.getByRole("region", {
      name: lang === "ar" ? "قائمة المنتجات" : "Product list",
      exact: true,
    });
    await region.focus();
    expect(await region.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    await page.keyboard.press(lang === "ar" ? "ArrowLeft" : "ArrowRight");
    await expect.poll(() => region.evaluate((el) => Math.abs(el.scrollLeft))).toBeGreaterThan(0);
    await region.evaluate((el) => {
      el.scrollLeft = 0;
    });
    await page
      .locator(".staff-product-identity")
      .first()
      .screenshot({ path: testInfo.outputPath(`identity-${lang}.png`) });
    api.delay(450);
    const next = page.getByRole("button", { name: lang === "ar" ? "التالي" : "Next", exact: true });
    await next.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await next.evaluate((el: HTMLElement) => el.focus({ preventScroll: true }));
    await page.keyboard.press("Enter");
    await settled(page);
    await expect(page.locator(".staff-list-heading")).toBeFocused();
    expect(
      await page.locator(".staff-list-heading").evaluate((el) => el.getBoundingClientRect().top),
    ).toBeGreaterThanOrEqual(0);
    await expect(page.locator("tbody tr")).toHaveCount(1);
    expect(new URL(page.url()).searchParams.get("page")).toBe("2");
    expect(new URL(page.url()).searchParams.getAll("tag")).toEqual(["a", "b"]);
    await expect(page.locator("tbody")).toContainText("sun-gold-sunflower-oil");
    const previous = page.getByRole("button", {
      name: lang === "ar" ? "السابق" : "Previous",
      exact: true,
    });
    await previous.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await previous.evaluate((el: HTMLElement) => el.focus({ preventScroll: true }));
    await page.keyboard.press("Enter");
    await settled(page);
    await expect(page.locator(".staff-list-heading")).toBeFocused();
    await expect(page.locator("tbody tr")).toHaveCount(10);
    expect(new URL(page.url()).searchParams.get("page")).toBe("1");
  });
}

test("late list/details cannot replace newer filters; preview failure, refresh and revision changes stay explicit", async ({
  page,
}) => {
  const api = await fixtures(page);
  api.delayedDetails.set("ghazal-butter", 900);
  await page.goto("/staff/products?lang=en&q=ghazal-butter");
  const search = page.getByLabel("Search ID or slug"),
    apply = page.getByRole("button", { name: "Apply", exact: true });
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await search.fill("nabateen");
  await search.press("Enter");
  await settled(page);
  await page.waitForTimeout(1000);
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await expect(page.locator("tbody tr")).toContainText("nabateen");
  await expect(page.locator("tbody tr")).not.toContainText("ghazal-butter");
  api.delayedSearches.set("ghazal", 900);
  await search.fill("ghazal");
  await apply.click();
  await expect(page.locator(".staff-product-results")).toHaveAttribute("aria-busy", "true");
  await search.fill("balqa");
  await search.press("Enter");
  await settled(page);
  await page.waitForTimeout(1000);
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await expect(page.locator("tbody tr")).toContainText("balqa");
  api.detailFailure("balqa");
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await settled(page);
  await expect(page.locator("tbody [role=alert]")).toBeVisible();
  await expect(page.locator(".staff-product-link")).toContainText("balqa");
  api.detailFailure("");
  await page.locator("tbody").getByRole("button", { name: "Retry", exact: true }).click();
  await settled(page);
  await expect(page.locator("tbody [role=alert]")).toHaveCount(0);
  const record = drafts.find((d) => d.id === "balqa")!;
  const previous = structuredClone(record);
  try {
    record.version = 10;
    record.draft = {
      ...record.draft,
      id: "new-balqa-draft",
      number: 4,
      body: { ...record.draft.body, nameEn: "Updated saved draft" },
    };
    summaries.find((row) => row.id === "balqa")!.version = 10;
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await settled(page);
    await expect(page.locator(".staff-product-link")).toContainText("Updated saved draft");
    await expect(page.locator("tbody small")).toContainText("draft revision 4");
    await expect(page.locator("tbody td").nth(1)).toHaveText("10");
  } finally {
    Object.assign(record, previous);
    summaries.find((row) => row.id === "balqa")!.version = 9;
  }
});
