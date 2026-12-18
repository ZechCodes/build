import { appendFile, readFile } from "node:fs/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import { navigationAppShim, mountNavigationBreadcrumbs } from "./navigationBreadcrumbSeed.mjs";
import { agentHeaderModuleGroups, mountAgentHeader } from "./agentHeaderSeed.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession({ plugins: [navigationAppShim], moduleGroups: agentHeaderModuleGroups }); }, 30_000);
afterAll(async () => { await session?.close(); });

// Resolve every local import in place, as a CSS bundler does. The harness
// otherwise injects additional copies of imported sheets after the entry.
async function resolvedStyles(url) {
  const source = await readFile(url, "utf8");
  const imports = [...source.matchAll(/@import\s+["']([^"']+)["'];/g)];
  let result = "";
  let start = 0;
  for (const item of imports) {
    result += source.slice(start, item.index) + await resolvedStyles(new URL(item[1], url));
    start = item.index + item[0].length;
  }
  return result + source.slice(start);
}

async function useProductionStyles(page) {
  const css = await resolvedStyles(new URL("../../src/styles.css", import.meta.url));
  await page.evaluate(() => document.querySelectorAll('style, link[rel="stylesheet"]').forEach((node) => node.remove()));
  await page.addStyleTag({ content: css });
}

for (const width of [390, 1280]) {
  it(`lays out the inbox choices in rows at ${width}px`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountNavigationBreadcrumbs(page, basePath, { theme: "dark", kind: "projectTask", inboxHeader: true, layout: "one" });
      await useProductionStyles(page);
      if (width < 900) await page.locator("#inbox-open").click();
      await page.locator("#inbox-rail [data-layout-menu]:visible").first().click();
      if (process.env.INBOX_CAPTURE_DIR) await page.screenshot({ path: `${process.env.INBOX_CAPTURE_DIR}/${width}.png` });
      const rows = page.locator(".layout-menu .layout-option");
      expect(await rows.count()).toBe(3);
      for (const row of await rows.all()) {
        const info = await row.evaluate((el) => {
          const [icon, text, check] = [...el.children].map((child) => child.getBoundingClientRect());
          const bounds = el.getBoundingClientRect();
          const title = el.querySelector('.mt').getBoundingClientRect();
          const description = el.querySelector('.md').getBoundingClientRect();
          return { direction: getComputedStyle(el).flexDirection, gap: getComputedStyle(el).gap,
            ordered: icon.right <= text.left && text.right <= check.left,
            stacked: title.bottom <= description.top && title.left === description.left,
            contained: bounds.left >= 0 && bounds.right <= innerWidth,
            rects: [icon, text, check, bounds].map(({ left, top, right, bottom }) => ({ left, top, right, bottom })) };
        });
        if (process.env.INBOX_CAPTURE_DIR) await appendFile(`${process.env.INBOX_CAPTURE_DIR}/bounds.txt`, `${width}: ${JSON.stringify(info)}\n`);
        expect(info).toMatchObject({ direction: "row", gap: "10px", ordered: true, stacked: true, contained: true });
      }
      const desc = rows.first().locator('.md');
      await desc.evaluate((el) => { el.textContent = 'A long description that should wrap onto several lines without clipping or covering the trailing selection indicator'; });
      const wrapping = await desc.evaluate((el) => ({ height: el.getBoundingClientRect().height, overflow: el.scrollWidth > el.clientWidth }));
      expect(wrapping.height).toBeGreaterThan(25);
      expect(wrapping.overflow).toBe(false);
      await page.keyboard.press('ArrowDown');
      const focused = await page.locator('.layout-option:focus').getAttribute('data-layout-choice');
      await page.keyboard.press('Enter');
      expect(await page.locator('.layout-menu').count()).toBe(0);
      await page.locator('#inbox-rail [data-layout-menu]:visible').first().click();
      expect(await page.locator(`[data-layout-choice="${focused}"]`).getAttribute('aria-checked')).toBe('true');
      await page.keyboard.press('Escape');
    }, { width });
  });
}

it('opens the same picker from the chat header and selects by touch', async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountAgentHeader(page, basePath, { theme: 'dark' });
    await useProductionStyles(page);
    const trigger = page.locator('.rail-head [data-chat-layout-menu]');
    await trigger.tap();
    expect(await trigger.getAttribute('aria-expanded')).toBe('true');
    await page.locator('[data-layout-choice="two"]').tap();
    expect(await page.locator('.layout-menu').count()).toBe(0);
    await trigger.tap();
    expect(await page.locator('[data-layout-choice="two"]').getAttribute('aria-checked')).toBe('true');
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);
