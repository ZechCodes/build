import { afterAll, beforeAll, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import { navigationAppShim, navigationFixtureModules, panelSearchSelector, showPanelSearch } from "./navigationBreadcrumbSeed.mjs";
import { mountNavigationPicker, navigationPickerModules } from "./navigationPickerSeed.mjs";

// Real Chromium key presses over the global Jump list. A project row holds the
// project link and its expand control; workspace results are single-target rows.
let session;
beforeAll(async () => {
  session = await openLayoutSession({
    plugins: [navigationAppShim],
    moduleGroups: [navigationFixtureModules(true), navigationPickerModules].map(Object.values),
  });
}, 30_000);
afterAll(async () => { await session?.close(); });

const focusName = () => {
  const node = document.activeElement;
  if (node.dataset.navigationBrowseProject) return `expand:${node.dataset.navigationBrowseProject}`;
  if (node.dataset.destination) return `${node.dataset.destinationKind}:${node.dataset.destination}`;
  return node.matches(".tb-filter") ? "search" : node.tagName;
};

async function pressSequence(page, keys) {
  const seen = [];
  for (const key of keys) {
    await page.keyboard.press(key);
    seen.push(await page.evaluate(focusName));
  }
  return seen;
}

async function openJump(page, basePath, query = "") {
  await mountNavigationPicker(page, basePath);
  await (await showPanelSearch(page)).click();
  await page.waitForFunction(() => document.activeElement?.matches(".tb-filter"));
  if (query) await page.keyboard.type(query);
  await page.waitForFunction(() => document.querySelector(".tbmenu-list [data-navigation-browse-project]"));
}

const untouched = async (page) => ({
  navigations: await page.evaluate(() => window.__navigationHarness.navigations.length),
  list: await page.locator(".tbmenu").getAttribute("data-list"),
});

for (const width of [1280, 390]) {
  it(`P5 jump_arrows_keep_the_column_across_project_rows ${width}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await openJump(page, basePath);
      const keys = ["ArrowDown", "ArrowDown", "ArrowRight", "ArrowDown", "ArrowDown", "ArrowDown", "ArrowUp", "ArrowLeft", "ArrowUp", "ArrowUp", "ArrowUp", "ArrowUp"];
      expect(await pressSequence(page, keys)).toEqual([
        "project:nav-device/build", "project:away-device/docs", "expand:away-device/docs",
        "expand:away-device/build", "expand:nav-device/docs", "expand:nav-device/build",
        "expand:nav-device/docs", "project:nav-device/docs", "project:away-device/build",
        "project:away-device/docs", "project:nav-device/build", "project:nav-device/docs",
      ]);
      expect(await untouched(page)).toEqual({ navigations: 0, list: "projects" });
      await page.keyboard.press("Escape");
      expect(await page.locator(panelSearchSelector).evaluate((trigger) => document.activeElement === trigger)).toBe(true);
    }, { width, height: width === 1280 ? 800 : 844, hasTouch: true });
  }, 40_000);
}

it("P5 jump_arrows_cross_mixed_search_results_and_single_target_rows", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openJump(page, basePath, "Build");
    const keys = ["ArrowDown", "ArrowRight", "ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown", "ArrowLeft", "ArrowUp", "ArrowUp", "ArrowUp"];
    expect(await pressSequence(page, keys)).toEqual([
      "project:away-device/build", "expand:away-device/build", "workspace:away-device/current",
      "expand:nav-device/build", "workspace:nav-device/current", "workspace:nav-device/sibling",
      "expand:away-device/build", "project:away-device/build", "workspace:nav-device/sibling",
      "workspace:nav-device/current", "project:nav-device/build",
    ]);
    expect(await untouched(page)).toEqual({ navigations: 0, list: "projects" });
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.__navigationHarness.navigations.length === 1);
  }, { width: 1280, height: 800 });
}, 40_000);

it("P5 jump_left_right_edit_the_search_text_and_activation_still_scopes", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openJump(page, basePath, "Build");
    const caret = () => page.locator(".tb-filter").evaluate((field) => [document.activeElement === field, field.selectionStart]);
    await page.keyboard.press("ArrowLeft");
    expect(await caret()).toEqual([true, 4]);
    await page.keyboard.press("ArrowRight");
    expect(await caret()).toEqual([true, 5]);
    expect(await pressSequence(page, ["ArrowDown", "ArrowRight"])).toEqual(["project:away-device/build", "expand:away-device/build"]);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector(".tbmenu")?.dataset.list === "workspaces");
    expect(await page.evaluate(() => window.__navigationHarness.navigations.length)).toBe(0);
  }, { width: 1280, height: 800 });
}, 40_000);
