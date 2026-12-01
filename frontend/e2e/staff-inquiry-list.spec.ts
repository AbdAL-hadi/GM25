import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import fs from "node:fs";

const pages: { id: string }[] = JSON.parse(
  fs.readFileSync(new URL("../../backend/data/pages-baseline.json", import.meta.url), "utf8"),
);

// Browser-local HTTP fixtures: no real sessions, MFA secrets or database writes.
const records = Array.from({ length: 12 }, (_, index) => ({
  id: `isolated-inquiry-${index}`,
  reference: `VOIC-TEST-${String(index).padStart(3, "0")}`,
  status: index % 2 ? "under_review" : "submitted",
  destination: index < 2 ? "Nablus" : "Amman",
  submittedAt: new Date(Date.UTC(2026, 10, index + 1)).toISOString(),
  customer: {
    name: `Test customer ${index}`,
    company: "Test company",
    email: "fixture@example.test",
  },
}));

async function fixtures(page: Page) {
  let delay = 0,
    fail = false,
    reads = 0;
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const p = url.searchParams;
    expect(route.request().method()).toBe("GET");
    let body: unknown;
    if (url.pathname === "/api/v1/auth/session") {
      body = {
        user: {
          id: "isolated-sales",
          role: "sales",
          emailVerified: true,
          name: "Test sales",
          email: "sales@example.test",
        },
        csrfToken: "browser-fixture-only",
        sessionExpired: false,
        staffAuth: "complete",
        permissions: ["staff:access", "inquiries:manage"],
      };
    } else if (url.pathname === "/api/v1/staff/access") {
      body = { role: "sales", permissions: ["staff:access", "inquiries:manage"] };
    } else if (url.pathname === "/api/v1/staff/inquiries/stats") {
      body = {
        total: 12,
        byStatus: { submitted: 6, under_review: 6 },
        scope: "all_submitted_inquiries",
        writesEnabled: false,
      };
    } else if (url.pathname === "/api/v1/staff/inquiries") {
      reads++;
      const shouldFail = fail;
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (shouldFail) return route.fulfill({ status: 503, json: { code: "UNAVAILABLE" } });
      const items = records
        .filter(
          (row) =>
            (!p.get("q") || `${row.reference} ${row.customer.name}`.includes(p.get("q")!)) &&
            (!p.get("destination") || row.destination === p.get("destination")) &&
            (!p.get("status") || row.status === p.get("status")),
        )
        .sort(
          (a, b) => (p.get("sort") === "asc" ? 1 : -1) * a.submittedAt.localeCompare(b.submittedAt),
        );
      const page = Number(p.get("page") || 1),
        pageSize = Number(p.get("pageSize") || 10);
      body = {
        items: items.slice((page - 1) * pageSize, page * pageSize),
        total: items.length,
        totalPages: Math.ceil(items.length / pageSize),
        page,
        pageSize,
      };
    } else if (url.pathname.startsWith("/api/v1/content/")) {
      body = pages.find((p) => p.id === url.pathname.split("/").at(-1));
      expect(body).toBeTruthy();
    } else {
      // Never let this synthetic staff context make real API calls.
      return route.fulfill({ status: 404, json: { code: "UNUSED_TEST_ENDPOINT" } });
    }
    await route.fulfill({ json: body });
  });
  return {
    setDelay: (value: number) => {
      delay = value;
    },
    setFail: (value: boolean) => {
      fail = value;
    },
    reads: () => reads,
  };
}

async function positionForm(page: Page) {
  await page.locator(".staff-inquiry-toolbar").evaluate((el) => {
    scrollTo({ top: el.getBoundingClientRect().top + scrollY - 90, behavior: "instant" });
  });
  expect(await page.evaluate(() => scrollY)).toBeGreaterThan(30);
}

async function preserved(page: Page, action: () => Promise<unknown>, loading = false) {
  const before = await page.evaluate(() => {
    const form = document.querySelector(".staff-inquiry-toolbar")!;
    const results = document.querySelector(".staff-inquiry-results")!;
    return {
      y: scrollY,
      form: form.getBoundingClientRect().top,
      height: results.getBoundingClientRect().height,
    };
  });
  await action();
  if (loading) {
    await expect(page.locator(".staff-inquiry-results")).toHaveAttribute("aria-busy", "true");
    expect(
      await page
        .locator(".staff-inquiry-results")
        .evaluate((el) => el.getBoundingClientRect().height),
    ).toBeGreaterThanOrEqual(before.height);
    expect(Math.abs((await page.evaluate(() => scrollY)) - before.y)).toBeLessThanOrEqual(1);
  }
  await expect(page.locator(".staff-inquiry-results")).toHaveAttribute("aria-busy", "false");
  const expectedY = await page.evaluate(
    (y) => Math.min(y, Math.max(0, document.documentElement.scrollHeight - innerHeight)),
    before.y,
  );
  const actualY = await page.evaluate(() => scrollY);
  expect(actualY).toBeGreaterThanOrEqual(expectedY);
  expect(actualY).toBeLessThanOrEqual(before.y);
  expect(
    await page.locator(".staff-inquiry-toolbar").evaluate((el) => el.getBoundingClientRect().top),
  ).toBe(before.form + before.y - actualY);
}

for (const lang of ["ar", "en"] as const) {
  for (const width of [320, 390, 1440]) {
    test(`${lang} ${width}px: list actions, focus, loading, history and dashboard navigation`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 1000 });
      const api = await fixtures(page);
      const text = (ar: string, en: string) => (lang === "ar" ? ar : en);
      const search = page.getByLabel(text("بحث بالمرجع أو العميل", "Search reference or customer"));
      const destination = page.getByLabel(
        text("الوجهة (مطابقة كاملة)", "Destination (exact match)"),
      );
      const sort = page.getByLabel(text("ترتيب تاريخ الإرسال", "Submission date order"));
      const apply = page.getByRole("button", {
        name: text("تطبيق البحث", "Apply search"),
        exact: true,
      });
      const clear = page.getByRole("link", {
        name: text("مسح الفلاتر", "Clear filters"),
        exact: true,
      });
      const refresh = page.getByRole("button", {
        name: text("تحديث القائمة", "Refresh list"),
        exact: true,
      });
      const count = page.locator(".staff-inquiry-results p[role=status]");
      await page.goto(`/staff/inquiries?lang=${lang}&page=2&pageSize=2&source=card&tag=a&tag=b`);
      await expect(count).toHaveText(text("١٢ نتيجة", "12 results"));
      await expect(page.locator("footer")).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      await positionForm(page);

      // Keyboard focus rings must have room outside both control rectangles.
      await apply.focus();
      await page.keyboard.press("Tab");
      await expect(clear).toBeFocused();
      const boxes = await page.locator(".staff-inquiry-actions").evaluate((el) => {
        const children = [...el.children].map((child) => {
          const r = child.getBoundingClientRect();
          const css = getComputedStyle(child);
          const ring = parseFloat(css.outlineWidth) + parseFloat(css.outlineOffset);
          return {
            x: r.x,
            y: r.y,
            right: r.right,
            bottom: r.bottom,
            ring,
            outline: css.outlineStyle,
            scroll: child.scrollWidth,
            width: child.clientWidth,
          };
        });
        return { children, viewport: innerWidth, overflow: document.documentElement.scrollWidth };
      });
      const [a, b] = boxes.children;
      expect(
        a.right + 6 <= b.x - 6 ||
          b.right + 6 <= a.x - 6 ||
          a.bottom + 6 <= b.y - 6 ||
          b.bottom + 6 <= a.y - 6,
      ).toBe(true);
      expect(b.outline).toBe("solid");
      for (const box of boxes.children) {
        expect(box.x).toBeGreaterThanOrEqual(6);
        expect(box.right).toBeLessThanOrEqual(width - 6);
        expect(box.scroll).toBeLessThanOrEqual(box.width + 1);
      }
      expect(boxes.overflow).toBeLessThanOrEqual(boxes.viewport);
      await page.screenshot({
        path: testInfo.outputPath(`actions-${lang}-${width}.png`),
        fullPage: true,
      });

      api.setDelay(500);
      await search.fill("VOIC-TEST-000");
      await positionForm(page);
      await preserved(page, () => apply.click(), true);
      await expect(count).toHaveText(text("نتيجة واحدة", "1 result"));
      await expect(apply).toBeFocused();
      const oneUrl = page.url();
      expect(new URL(oneUrl).searchParams.get("page")).toBe("1");
      expect(new URL(oneUrl).searchParams.get("pageSize")).toBe("2");
      expect(new URL(oneUrl).searchParams.get("source")).toBe("card");
      expect(new URL(oneUrl).searchParams.getAll("tag")).toEqual(["a", "b"]);
      expect(new URL(oneUrl).searchParams.get("lang")).toBe(lang === "en" ? "en" : null);

      await search.fill("missing");
      await positionForm(page);
      const oneY = await page.evaluate(() => scrollY);
      await preserved(page, () => search.press("Enter"), true);
      await expect(search).toBeFocused();
      await expect(count).toHaveText(text("لا توجد نتائج", "0 results"));
      const zeroUrl = page.url();
      await page.evaluate(() => scrollBy({ top: 25, behavior: "instant" }));
      const zeroHistoryY = await page.evaluate(() => scrollY);
      await page.goBack();
      await expect(page.locator(".staff-inquiry-results")).toHaveAttribute("aria-busy", "false");
      await expect.poll(() => page.evaluate(() => scrollY)).toBe(oneY);
      expect(page.url()).toBe(oneUrl);
      await expect(search).toHaveValue("VOIC-TEST-000");
      await expect(count).toHaveText(text("نتيجة واحدة", "1 result"));
      await page.evaluate(() => scrollBy({ top: 20, behavior: "instant" }));
      await page.goForward();
      await expect(page.locator(".staff-inquiry-results")).toHaveAttribute("aria-busy", "false");
      await expect.poll(() => page.evaluate(() => scrollY)).toBe(zeroHistoryY);
      expect(page.url()).toBe(zeroUrl);
      await expect(search).toHaveValue("missing");

      await positionForm(page);
      await preserved(page, () => clear.click(), true);
      await expect(clear).toBeFocused();
      await expect(count).toHaveText(text("١٢ نتيجة", "12 results"));
      await expect(search).toHaveValue("");
      expect(new URL(page.url()).searchParams.getAll("tag")).toEqual(["a", "b"]);
      expect(new URL(page.url()).searchParams.get("pageSize")).toBe("10");
      const clearUrl = page.url();

      await sort.selectOption("asc");
      expect(page.url()).toBe(clearUrl); // Existing sort semantics: apply with the form.
      await positionForm(page);
      await preserved(page, () => apply.click(), true);
      expect(new URL(page.url()).searchParams.get("sort")).toBe("asc");
      await expect(page.locator("tbody tr").first()).toContainText("VOIC-TEST-000");
      const beforeReads = api.reads();
      await positionForm(page);
      await preserved(page, () => refresh.click(), true);
      expect(api.reads()).toBeGreaterThan(beforeReads);
      await expect(refresh).toBeFocused();

      await destination.fill("Nablus");
      await positionForm(page);
      await preserved(page, () => destination.press("Enter"), true);
      await expect(count).toHaveText(text("نتيجتان", "2 results"));
      await expect(page.locator("tbody tr")).toHaveCount(2);
      await expect(sort).toHaveValue("asc");
      api.setFail(true);
      await preserved(page, () => refresh.click(), true);
      await expect(page.locator(".staff-inquiry-results [role=alert]")).toBeVisible();
      await expect(count).toHaveCount(0); // A failed real read stays explicit.
      api.setFail(false);
      await preserved(page, () => refresh.click(), true);
      await expect(count).toHaveText(text("نتيجتان", "2 results"));

      const accessibility = await new AxeBuilder({ page })
        .include(".staff-inquiry-toolbar")
        .include(".staff-inquiry-results")
        .analyze();
      expect(accessibility.violations).toEqual([]);

      // Route navigation still scrolls to the top and focuses the new heading.
      await page
        .locator('.staff-sidebar a[href="/staff' + (lang === "en" ? "?lang=en" : "") + '"]')
        .click();
      await expect(page.locator(".staff-overview-grid")).toBeVisible();
      await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
      const statusCard = page.locator(".staff-overview-link").first();
      await statusCard.scrollIntoViewIfNeeded();
      await statusCard.click();
      await expect(count).toHaveText(text("٦ نتائج", "6 results"));
      await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
      expect(new URL(page.url()).searchParams.get("status")).toBe("submitted");
      await expect(page.locator("h1")).toBeFocused();
      await expect(page.getByLabel(text("الحالة", "Status"), { exact: true })).toHaveValue(
        "submitted",
      );
      await page.goBack();
      await expect(page.locator(".staff-overview-grid")).toBeVisible();
      await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
      await page.goForward();
      await expect(count).toHaveText(text("٦ نتائج", "6 results"));
      await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
    });
  }
}
