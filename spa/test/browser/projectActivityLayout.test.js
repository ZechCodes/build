import { expect, it } from "vitest";
import { useLayoutSession } from "./layoutHarness.mjs";
import { mountProjectActivityPage, TODAY } from "./projectActivitySeed.mjs";

const session = await useLayoutSession();

for (const [width, weeks] of [[320, 13], [390, 13], [700, 26], [1280, 52]]) {
  it(`fits ${weeks} weeks at ${width}px without scrolling sideways`, () => session.withPage(async ({ page, basePath }) => {
    await mountProjectActivityPage(page, basePath, { day: TODAY });
    const layout = await page.evaluate(() => {
      const cells = [...document.querySelectorAll(".pa-cell button")].map((cell) => cell.getBoundingClientRect());
      return {
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        columns: new Set(cells.map((box) => Math.round(box.left))).size,
        smallest: Math.min(...cells.map((box) => Math.min(box.width, box.height))),
      };
    });
    expect(layout.overflow).toBe(0);
    expect(layout.columns).toBe(weeks);
    expect(layout.smallest).toBeGreaterThanOrEqual(width < 520 ? 16 : 10);
  }, { width, height: 900 }));
}

it("changes the weeks shown with the width and keeps the open day", () => session.withPage(async ({ page, basePath }) => {
  await mountProjectActivityPage(page, basePath, { day: TODAY });
  const weeks = () => page.locator(".pa-grid").evaluate((grid) => grid.style.getPropertyValue("--pa-weeks"));
  expect(await weeks()).toBe("52");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(weeks).toBe("13");
  expect(await page.locator('.pa-cell[aria-selected="true"] button').getAttribute("data-day")).toBe(TODAY);
}, { width: 1280, height: 900 }));

it("opens and closes a day from the keyboard", () => session.withPage(async ({ page, basePath }) => {
  await mountProjectActivityPage(page, basePath);
  await page.locator(`button[data-day="${TODAY}"]`).focus();
  await page.keyboard.press("Enter");
  await page.locator(".pa-commit").first().waitFor();
  expect(await page.evaluate(() => document.activeElement.matches("[data-day-title]"))).toBe(true);
  await page.locator("[data-close-day]").press("Enter");
  expect(await page.evaluate(() => document.activeElement.dataset.day)).toBe(TODAY);
  expect(await page.evaluate(() => window.changes)).toEqual([TODAY, null]);
}, { width: 1280, height: 900 }));

for (const width of [320, 1280]) {
  it(`runs the largest size's bar up to the sizes at ${width}px`, () => session.withPage(async ({ page, basePath }) => {
    await mountProjectActivityPage(page, basePath);
    const gap = await page.evaluate(() => {
      const row = document.querySelector(".pa-sizes tbody tr");
      return row.querySelector("td").getBoundingClientRect().left - row.querySelector(".pa-size-bar i").getBoundingClientRect().right;
    });
    expect(Math.abs(gap)).toBeLessThanOrEqual(1);
  }, { width, height: 900 }));
}

it("counts the project's work off the cached feed", () => session.withPage(async ({ page, basePath }) => {
  await mountProjectActivityPage(page, basePath);
  expect(await page.locator(".pa-figures strong").allTextContents()).toEqual(["1", "2"]);
}, { width: 1280, height: 900 }));
