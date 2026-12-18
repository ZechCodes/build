import { build } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import { mountStatusDotInbox } from "./inboxStatusDotSeed.mjs";

let session;
let productionCss;

beforeAll(async () => {
  // Build the real entry: source fixtures inject shell.css again after the
  // base styles, hiding padding regressions caused by production chunk order.
  const bundle = await build({ logLevel: "silent", build: { write: false } });
  const assets = new Map(bundle.output.filter((asset) => asset.type === "asset")
    .map((asset) => [asset.fileName, asset.source]));
  productionCss = [...String(assets.get("index.html")).matchAll(/<link[^>]+href="\/app\/static\/([^\"]+\.css)"/g)]
    .map(([, name]) => assets.get(name)).join("\n");
  expect(productionCss).toContain(".inbox-entry");
  session = await openLayoutSession();
});
afterAll(async () => { await session?.close(); });

for (const { label, width, floating } of [
  { label: "pinned desktop", width: 1280, floating: false },
  { label: "floating desktop", width: 1280, floating: true },
  { label: "floating phone", width: 390, floating: true },
]) {
  it.each([false, true])(`preserves main's row padding and dots in the production ${label} (grouped: %s)`, async (grouped) => {
    await session.withPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await mountStatusDotInbox(page, basePath, { grouped, floating });
      await page.evaluate(({ css }) => {
        document.querySelectorAll('link[rel="stylesheet"], style').forEach((node) => node.remove());
        const sheet = document.createElement("style");
        sheet.textContent = css;
        document.head.appendChild(sheet);
        document.querySelector('[data-key="workspace:layout-device/attention"]').classList.add("active");
      }, { css: productionCss });
      const measurements = await page.locator(".inbox-entry").evaluateAll((rows) => rows.map((row) => {
        const rail = document.querySelector("#inbox-rail");
        const panel = rail.getBoundingClientRect();
        const bounds = row.getBoundingClientRect();
        const name = row.querySelector(".stitle").getBoundingClientRect();
        const dot = row.querySelector(".inbox-status-dot")?.getBoundingClientRect();
        const css = getComputedStyle(row);
        const innerLeft = panel.left + rail.clientLeft;
        // The docked panel is a share of the window (34vw), so its width is
        // seldom whole: measure its inner edge, not the rounded clientWidth.
        const innerRight = panel.right - parseFloat(getComputedStyle(rail).borderRightWidth);
        return { key: row.dataset.key, quiet: row.classList.contains("inbox-quiet"),
          padding: [css.paddingTop, css.paddingRight, css.paddingBottom, css.paddingLeft],
          left: bounds.left - innerLeft, right: innerRight - bounds.right,
          name: name.left - innerLeft, dot: dot && { left: dot.left - innerLeft, right: dot.right - innerLeft },
          radius: css.borderRadius };
      }));
      console.log(`Production inbox geometry ${label}, grouped=${grouped}: ${JSON.stringify(measurements)}`);
      for (const row of measurements) {
        // Main's fill spans the panel; its text and entire status dot are inset.
        expect.soft([row.left, row.right], row.key).toEqual([0, 0]);
        expect.soft(row.radius, row.key).toBe("0px");
        // Grouped rows take #1215's tighter Projects-face insets: 4px less on
        // the left, 15px (19px quiet) less padding on the right.
        expect.soft(row.name, row.key).toBe(grouped ? 37 : row.quiet ? 36 : 23);
        expect.soft(row.padding[0], row.key).toBe(row.quiet ? "8px" : "10px");
        expect.soft(row.padding[2], row.key).toBe(row.quiet ? "8px" : "10px");
        expect.soft(row.padding[1], row.key).toBe(row.quiet ? grouped ? "36px" : "50px" : grouped ? "13px" : "23px");
        if (row.dot) {
          expect.soft(row.dot.left, row.key).toBeGreaterThanOrEqual(10);
          expect.soft(row.dot.right, row.key).toBeLessThan(row.name);
        }
      }
    }, { width, height: 800, hasTouch: width === 390 });
  });
}
