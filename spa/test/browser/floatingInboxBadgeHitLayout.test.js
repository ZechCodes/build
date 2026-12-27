import { afterAll, beforeAll, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import { targetPixels } from "./chevronHitTargetHarness.mjs";
import { mountNavigationBreadcrumbs, navigationAppShim, navigationFixtureModules } from "./navigationBreadcrumbSeed.mjs";

let session;
beforeAll(async () => {
  session = await openLayoutSession({
    plugins: [navigationAppShim],
    moduleGroups: [Object.values(navigationFixtureModules(true))],
  });
}, 30_000);
afterAll(async () => { await session?.close(); });

const settle = (page) => page.evaluate(() => new Promise((resolve) => {
  requestAnimationFrame(() => requestAnimationFrame(resolve));
}));

async function switcherGeometry(page) {
  const switcher = page.locator(".tb-sel");
  const pixels = await targetPixels(switcher);
  const glyphX = await switcher.evaluate((button) =>
    button.querySelector("svg").getBoundingClientRect().left - document.querySelector("#view").getBoundingClientRect().left);
  return { ...pixels, glyphX };
}

for (const width of [320, 390, 901, 1280]) for (const inset of [0, 20]) for (const directory of [true, false]) {
  it(`keeps the unread badge off the switcher hit area at ${width}px, safe-area ${inset}px, rail ${directory}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { left: inset } });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await mountNavigationBreadcrumbs(page, basePath, { kind: "project", inboxHeader: true, layout: "workspace" });
      await page.evaluate((directory) => {
        if (!directory) document.querySelector("#dir-rail").replaceChildren();
        window.__layoutModules.attention.publishInboxAttentionCount(0);
      }, directory);
      await settle(page);
      expect(await page.evaluate(() => [document.body.dataset.layout, document.body.classList.contains("panel-open")]))
        .toEqual(["workspace", false]);
      const before = await switcherGeometry(page);
      expect(before.width).toBeGreaterThanOrEqual(44);
      expect(before.height).toBe(44);
      expect(before.sampled).toBe(Math.round(before.width) * 44);
      expect(before.misses).toEqual([]);

      await page.evaluate(() => {
        window.__layoutModules.attention.publishInboxAttentionCount(200, { asks: 1, updates: 0 });
      });
      await settle(page);
      expect(await page.locator(".inbox-open-count").textContent()).toBe("?99+");
      const after = await switcherGeometry(page);
      expect(after.width).toBe(before.width);
      expect(after.height).toBe(44);
      expect(after.glyphX).toBe(before.glyphX);
      expect(after.sampled).toBe(before.sampled);
      expect(after.misses).toEqual([]);

      const inboxPoints = await page.locator("#inbox-open").evaluate((button) => {
        const box = button.getBoundingClientRect();
        const badge = button.querySelector(".inbox-open-count").getBoundingClientRect();
        return [
          { x: box.left + box.width / 2, y: box.top + box.height / 2 },
          { x: (Math.max(box.left, badge.left) + Math.min(box.right, badge.right)) / 2,
            y: (Math.max(box.top, badge.top) + Math.min(box.bottom, badge.bottom)) / 2 },
        ].map((point) => ({ ...point, owned: button.contains(document.elementFromPoint(point.x, point.y)) }));
      });
      for (const point of inboxPoints) {
        expect(point.owned).toBe(true);
        await page.mouse.click(point.x, point.y);
        expect(await page.locator("body").evaluate((body) => body.classList.contains("panel-open"))).toBe(true);
        await page.keyboard.press("Escape");
        expect(await page.locator("body").evaluate((body) => body.classList.contains("panel-open"))).toBe(false);
        expect(await page.evaluate(() => document.activeElement?.id)).toBe("inbox-open");
      }
    }, { width, height: 800 });
  });
}
