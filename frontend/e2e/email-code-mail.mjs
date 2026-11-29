import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
// Synthetic non-authorizing samples only. Does not connect to SMTP or a mailbox.
export async function checkEmailCodeMail(templates) {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  let count = 0;
  try {
    const page = await browser.newPage();
    for (const { lang, purpose, html, text } of templates) {
      assert.match(text, /\n00123456\n/);
      assert.ok(!/https?:|token=|Fitmind|Laravel/i.test(html + text));
      for (const width of [320, 390, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await page.setContent(html);
        assert.equal(await page.locator("html").getAttribute("dir"), lang === "ar" ? "rtl" : "ltr");
        assert.equal(await page.locator(".code").getAttribute("dir"), "ltr");
        assert.equal(await page.locator(".code").textContent(), "00123456");
        assert.equal(
          await page.locator(".code").evaluate((el) => getComputedStyle(el).userSelect),
          "text",
        );
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
          false,
        );
        await page.screenshot({
          path: `.tmp/email-template-${purpose}-${lang}-${width}.png`,
          fullPage: true,
        });
        count++;
      }
    }
    return { passed: true, rendered: count, engine: "Chrome; not an inbox/client delivery test" };
  } finally {
    await browser.close();
  }
}
