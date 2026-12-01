import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";

const products = JSON.parse(
  fs.readFileSync(new URL("../../backend/data/catalog-baseline.json", import.meta.url), "utf8"),
);
const pages = JSON.parse(
  fs.readFileSync(new URL("../../backend/data/pages-baseline.json", import.meta.url), "utf8"),
);

async function fixture(page: Page, kind: "products" | "inquiries") {
  let total = 11,
    delay = 450;
  const items = products.map((p: any, index: number) =>
    kind === "products"
      ? {
          id: p.id,
          slug: p.slug,
          version: 1,
          archived: false,
          published: true,
          review: false,
          changed: false,
          updatedAt: "2026-12-01T08:00:00Z",
        }
      : {
          id: `inquiry-${index}`,
          reference: `VOIC-TEST-${String(index).padStart(3, "0")}`,
          status: "submitted",
          destination: "Nablus",
          submittedAt: "2026-12-01T08:00:00Z",
          customer: { name: `Fixture ${index}`, company: "Test", email: "fixture@example.test" },
        },
  );
  await page.route("**/api/v1/**", async (route) => {
    expect(route.request().method()).toBe("GET");
    const url = new URL(route.request().url());
    let body: unknown;
    if (url.pathname.endsWith("/auth/session"))
      body = {
        user: {
          id: "layout-fixture",
          role: "administrator",
          emailVerified: true,
          name: "Layout fixture",
          email: "fixture@example.test",
        },
        csrfToken: "fixture-only",
        staffAuth: "complete",
        sessionExpired: false,
        permissions: ["staff:access", "content:edit", "inquiries:manage"],
      };
    else if (url.pathname.endsWith("/staff/access"))
      body = {
        role: "administrator",
        permissions: ["staff:access", "content:edit", "inquiries:manage"],
      };
    else if (url.pathname.startsWith("/api/v1/content/"))
      body = pages.find((p: any) => p.id === url.pathname.split("/").at(-1));
    else if (
      url.pathname === `/api/v1/staff/${kind === "products" ? "content/products" : "inquiries"}`
    ) {
      const q = url.searchParams.get("q") || "",
        current = Number(url.searchParams.get("page") || 1);
      const filtered = items
        .slice(0, total)
        .filter((row: any) => `${row.id} ${row.slug || row.reference}`.includes(q));
      const size = Number(url.searchParams.get("pageSize") || 10);
      body = {
        items: filtered.slice((current - 1) * size, current * size),
        total: filtered.length,
        page: current,
        pageSize: size,
        totalPages: Math.max(1, Math.ceil(filtered.length / size)),
      };
      await new Promise((resolve) => setTimeout(resolve, delay));
    } else if (url.pathname.startsWith("/api/v1/staff/content/products/")) {
      const p = products.find((p: any) => p.id === url.pathname.split("/").at(-1));
      body = {
        id: p.id,
        version: 1,
        draft: {
          id: `draft-${p.id}`,
          number: 1,
          body: { nameAr: p.name, nameEn: p.englishName, image: p.image || null },
        },
      };
    } else return route.fulfill({ status: 404, json: { code: "UNUSED_FIXTURE" } });
    await route.fulfill({ json: body });
  });
  return {
    limit: (value: number) => {
      total = value;
    },
    delay: (value: number) => {
      delay = value;
    },
  };
}

for (const kind of ["products", "inquiries"] as const)
  for (const lang of ["ar", "en"] as const)
    for (const width of [390, 1440]) {
      test(`${kind} ${lang} ${width}px: temporary reservation and natural 10/1/0-row results`, async ({
        page,
      }, testInfo) => {
        test.setTimeout(60_000);
        await page.setViewportSize({ width, height: 900 });
        const api = await fixture(page, kind);
        const result = page.locator(
          kind === "products" ? ".staff-product-results" : ".staff-inquiry-results",
        );
        const toolbar = page.locator(
          kind === "products" ? ".staff-product-toolbar" : ".staff-inquiry-toolbar",
        );
        const rows = result.locator("tbody tr");
        const pick = (ar: string, en: string) => (lang === "ar" ? ar : en);
        const search = toolbar.locator("input").first();
        const apply = page.getByRole("button", {
          name: kind === "products" ? pick("تطبيق", "Apply") : pick("تطبيق البحث", "Apply search"),
          exact: true,
        });
        const refresh = page.getByRole("button", {
          name:
            kind === "products" ? pick("تحديث", "Refresh") : pick("تحديث القائمة", "Refresh list"),
          exact: true,
        });
        const heading = result.locator(".staff-list-heading");
        const layout = async () =>
          result.evaluate((el) => ({
            outer: el.getBoundingClientRect().height,
            inner: el.firstElementChild!.getBoundingClientRect().height,
            min: el.style.minHeight,
          }));
        const settled = async (count: number) => {
          await expect(result).toHaveAttribute("aria-busy", "false");
          await expect(rows).toHaveCount(count);
          await expect(result.locator('[aria-busy="true"]')).toHaveCount(0);
          await expect.poll(async () => (await layout()).min).toBe("");
          const size = await layout();
          expect(Math.abs(size.outer - size.inner)).toBeLessThanOrEqual(1);
        };
        const positionForm = async () => {
          await toolbar.evaluate((el) =>
            scrollTo({ top: scrollY + el.getBoundingClientRect().top - 160, behavior: "instant" }),
          );
          expect(await page.evaluate(() => scrollY)).toBeGreaterThan(0);
        };
        const pending = async (height: number, y: number) => {
          await expect(result).toHaveAttribute("aria-busy", "true");
          expect((await layout()).outer).toBeGreaterThanOrEqual(height - 1);
          expect(await page.evaluate(() => scrollY)).toBe(y);
        };
        const retainedOrClamped = async (y: number) => {
          const actual = await page.evaluate(() => scrollY);
          const lowest = await page.evaluate(
            (y) => Math.min(y, Math.max(0, document.documentElement.scrollHeight - innerHeight)),
            y,
          );
          expect(actual).toBeGreaterThanOrEqual(lowest);
          expect(actual).toBeLessThanOrEqual(y);
        };
        const submit = async (q: string, count: number, enter = false) => {
          await search.fill(q);
          await positionForm();
          const size = (await layout()).outer,
            y = await page.evaluate(() => scrollY);
          await (enter ? search.press("Enter") : apply.click());
          await pending(size, y);
          await settled(count);
          await retainedOrClamped(y);
          await expect(enter ? search : apply).toBeFocused();
        };
        await page.goto(`/staff/${kind}?lang=${lang}&tag=a&tag=b`);
        await settled(10);
        await expect(page.locator("footer")).toBeVisible();
        await page.evaluate(() => document.fonts.ready);
        const fullHeight = (await layout()).outer;
        // A reader at the pager should see the new results, never the document top/footer.
        const next = result.getByRole("button", { name: pick("التالي", "Next"), exact: true });
        await next.evaluate((el: HTMLElement) => {
          el.scrollIntoView({ block: "center", behavior: "instant" });
          el.focus({ preventScroll: true });
        });
        const deepY = await page.evaluate(() => scrollY);
        await page.keyboard.press("Enter");
        await pending(fullHeight, deepY);
        await settled(1);
        expect((await layout()).outer).toBeLessThan(fullHeight / 2);
        expect(
          await heading.evaluate((el) => el.getBoundingClientRect().top),
        ).toBeGreaterThanOrEqual(0);
        expect(await heading.evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThan(900);
        expect(await page.evaluate(() => scrollY)).toBeGreaterThan(0);
        await expect(heading).toBeFocused();
        expect(new URL(page.url()).searchParams.get("page")).toBe("2");
        expect(new URL(page.url()).searchParams.getAll("tag")).toEqual(["a", "b"]);
        const singleY = await page.evaluate(() => scrollY);
        await page.goBack();
        await settled(10);
        await expect.poll(() => page.evaluate(() => scrollY)).toBe(deepY);
        await page.goForward();
        await settled(1);
        await expect.poll(() => page.evaluate(() => scrollY)).toBe(singleY);
        // Cached page one: if its result heading is already visible, do not move it.
        const previous = result.getByRole("button", {
          name: pick("السابق", "Previous"),
          exact: true,
        });
        await previous.evaluate((el: HTMLElement) => el.focus({ preventScroll: true }));
        const visibleY = await page.evaluate(() => scrollY);
        await page.keyboard.press("Enter");
        await pending((await layout()).outer, visibleY);
        await settled(10);
        expect(await page.evaluate(() => scrollY)).toBe(visibleY);

        const singleQuery = kind === "products" ? products[10].id : "VOIC-TEST-010";
        api.delay(750);
        await submit(singleQuery, 1);
        expect(new URL(page.url()).searchParams.get("page")).toBe("1");
        expect((await layout()).outer).toBeLessThan(fullHeight / 2);
        await submit("missing", 0, true);
        expect((await layout()).outer).toBeLessThan(250);
        const emptyY = await page.evaluate(() => scrollY);
        await page.goBack();
        await settled(1);
        await page.goForward();
        await settled(0);
        await expect.poll(() => page.evaluate(() => scrollY)).toBe(emptyY);
        await submit("", 10);
        // Refresh membership changes keep the form still, and release the reservation.
        for (const count of [1, 0, 10]) {
          api.limit(count);
          await positionForm();
          const y = await page.evaluate(() => scrollY),
            height = (await layout()).outer;
          await refresh.click();
          await pending(height, y);
          await settled(count);
          await retainedOrClamped(y);
          await expect(refresh).toBeFocused();
          if (count < 10) expect((await layout()).outer).toBeLessThan(fullHeight / 2);
        }
        await submit(singleQuery, 0, true); // Current fixture has only the first ten items.
        await page.screenshot({
          path: testInfo.outputPath(`${kind}-${lang}-${width}-empty.png`),
          fullPage: true,
        });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
      });
    }
