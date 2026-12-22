import { afterAll, beforeAll, expect, it } from "vitest";
import { activeResult, isFocused, openCenteredSearch, searchDialog, searchInput, searchTab } from "./globalSearchPage.mjs";
import { openLayoutSession } from "./layoutHarness.mjs";
import { navigationAppShim, navigationFixtureModules, panelSearchSelector, showPanelSearch } from "./navigationBreadcrumbSeed.mjs";
import { mountNavigationPicker, navigationPickerModules } from "./navigationPickerSeed.mjs";

// Real Chromium key presses over the search results: one column, walked while
// the caret stays in the search box.
let session;
beforeAll(async () => {
  session = await openLayoutSession({
    plugins: [navigationAppShim],
    moduleGroups: [navigationFixtureModules(true), navigationPickerModules].map(Object.values),
  });
}, 30_000);
afterAll(async () => { await session?.close(); });

const resultKeys = (page) => page.locator("[data-search-row]").evaluateAll((rows) => rows.map((row) => row.dataset.key));
const navigations = (page) => page.evaluate(() => window.__navigationHarness.navigations);

for (const width of [1280, 390]) {
  it(`P5 arrows walk every result and turn over at the ends ${width}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountNavigationPicker(page, basePath);
      await (await showPanelSearch(page)).click();
      await searchTab(page, "Workspaces").click();
      const keys = await resultKeys(page);
      expect(keys.length).toBeGreaterThan(10);
      expect(await activeResult(page)).toBe(keys[0]);

      for (const key of keys.slice(1)) {
        await page.keyboard.press("ArrowDown");
        expect(await activeResult(page)).toBe(key);
        const shown = await page.evaluate(() => {
          const list = document.querySelector(".global-search-results").getBoundingClientRect();
          const row = document.querySelector('.global-search-results [aria-selected="true"]').getBoundingClientRect();
          return row.top >= list.top - 1 && row.bottom <= list.bottom + 1;
        });
        expect(shown, key).toBe(true);
      }
      await page.keyboard.press("ArrowDown");
      expect(await activeResult(page)).toBe(keys[0]);
      await page.keyboard.press("ArrowUp");
      expect(await activeResult(page)).toBe(keys.at(-1));

      expect(await isFocused(searchInput(page))).toBe(true);
      expect(await navigations(page)).toEqual([]);
      await page.keyboard.press("Escape");
      expect(await isFocused(page.locator(panelSearchSelector))).toBe(true);
    }, { width, height: width === 1280 ? 800 : 844, hasTouch: true });
  }, 40_000);
}

it("P5 left and right edit the text in the box, and turn the tabs once a tab has the focus", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountNavigationPicker(page, basePath);
    await openCenteredSearch(page);
    await page.keyboard.type("Build");
    const caret = () => searchInput(page).evaluate((field) => field.selectionStart);
    await page.keyboard.press("ArrowLeft");
    expect(await caret()).toBe(4);
    await page.keyboard.press("ArrowRight");
    expect(await caret()).toBe(5);

    await page.keyboard.press("Tab");
    expect(await isFocused(searchTab(page, "All"))).toBe(true);
    for (const name of ["Agents", "Tasks", "Projects"]) {
      await page.keyboard.press("ArrowRight");
      expect(await isFocused(searchTab(page, name))).toBe(true);
      expect(await searchInput(page).inputValue()).toBe("Build");
    }
    expect((await resultKeys(page)).sort()).toEqual(["projects/project:away-device/build", "projects/project:nav-device/build"]);

    await page.keyboard.press("ArrowDown");
    expect(await isFocused(searchInput(page))).toBe(true);
    const chosen = (await activeResult(page)).split(":")[1].split("/");
    await page.keyboard.press("Enter");
    await expect.poll(() => navigations(page)).toEqual([expect.objectContaining({ deviceId: chosen[0], projectId: chosen[1] })]);
    await searchDialog(page).waitFor({ state: "detached" });
  }, { width: 1280, height: 800 });
}, 40_000);
