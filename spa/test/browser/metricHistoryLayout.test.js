// The history section in real Chromium, on a phone and a desktop in both
// themes: nothing spills, bars are wide enough to see, gaps look like gaps.

import { afterAll, beforeAll, expect, it } from "vitest";
import { historyReply } from "../metricHistorySeed.mjs";
import { captureLayout, loadBrowserModules, openLayoutSession } from "./layoutHarness.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession(); }, 30_000);
afterAll(async () => session?.close());

async function mountHistory(page, basePath, theme) {
  await page.evaluate((theme) => {
    document.documentElement.dataset.theme = theme;
    document.body.innerHTML = `<main id="host" style="max-width:900px;margin:0 auto;padding:16px"></main>`;
  }, theme);
  await loadBrowserModules(page, {
    styles: "src/styles.css", cache: "src/core/localCache.js", history: "src/core/deviceMetricHistory.js",
    view: "src/views/deviceDashboard/metricHistory.js",
  }, basePath);
  await page.evaluate(async (reply) => {
    const { cache, history, view } = window.__layoutModules;
    document.body.style.overflow = "auto";
    await cache.writeCached(history.metricHistoryAddress("dev-1", "24h"), { reply, problem: "" });
    view.mountMetricHistory(document.querySelector("#host"), { deviceId: "dev-1", range: "24h" });
  }, historyReply());
  await page.locator(".mh-chart").nth(2).waitFor();
}

for (const width of [375, 1280]) {
  for (const theme of ["light", "dark"]) {
    it(`fits and stays readable at ${width}px in ${theme}`, async () => {
      await session.withPage(async ({ page, basePath }) => {
        await mountHistory(page, basePath, theme);
        const seen = await page.evaluate(() => {
          const box = (node) => node.getBoundingClientRect();
          const host = box(document.querySelector("#host"));
          return {
            spills: [...document.querySelectorAll("#host *")]
              .filter((node) => !node.closest(".sr-only") && box(node).right > host.right + 1).map((node) => node.className),
            thinnest: Math.min(...[...document.querySelectorAll(".mh-average:not(.mh-swatch)")].map((node) => box(node).width)),
            buttons: Math.min(...[...document.querySelectorAll(".mh-ranges button")].map((node) => box(node).height)),
            hatched: getComputedStyle(document.querySelector(".mh-slot.mh-gap")).backgroundImage,
          };
        });
        expect(seen.spills).toEqual([]);
        expect(seen.thinnest).toBeGreaterThanOrEqual(2);
        expect(seen.buttons).toBeGreaterThanOrEqual(36);
        expect(seen.hatched).toContain("repeating-linear-gradient");
        await captureLayout(page, `metric-history-${width}-${theme}.png`);

        const chart = page.locator(".mh-chart").first();
        const before = await chart.boundingBox();
        await chart.locator(".mh-plot").hover();
        expect(await chart.locator(".mh-readout").textContent()).toMatch(/average|no readings/);
        expect((await chart.boundingBox()).height).toBe(before.height);
        await chart.locator("summary").click();
        await chart.locator("tbody tr").first().waitFor();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await captureLayout(page, `metric-history-table-${width}-${theme}.png`);
      }, { width, height: 1000 });
    }, 60_000);
  }
}
