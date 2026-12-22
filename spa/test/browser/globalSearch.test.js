import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activeResult, isFocused, openCenteredSearch, searchDialog, searchInput, searchPanel, searchRowSelector, searchTab,
} from "./globalSearchPage.mjs";
import { AWAY, chosenConversation, globalSearchModuleGroups, HERE, mountGlobalSearch, navigations } from "./globalSearchSeed.mjs";
import { captureLayout, openLayoutSession } from "./layoutHarness.mjs";
import { navigationAppShim, panelSearchSelector, showPanelSearch } from "./navigationBreadcrumbSeed.mjs";

// The search in real Chromium: opened from the keyboard on any page and from
// the Inbox, over cached records of two devices.
let session;
beforeAll(async () => {
  session = await openLayoutSession({ plugins: [navigationAppShim], moduleGroups: globalSearchModuleGroups });
}, 30_000);
afterAll(async () => { await session?.close(); });

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844, hasTouch: true };
const searching = (check, { size = DESKTOP, ...options } = {}) => session.withPage(async ({ page, basePath }) => {
  page.setDefaultTimeout(6000);
  await mountGlobalSearch(page, basePath, options);
  await check(page);
}, size);

const box = (locator) => locator.evaluate((element) => element.getBoundingClientRect().toJSON());
const gone = (page) => searchDialog(page).waitFor({ state: "detached" });
const taskKey = (projectKey, id) => `task:${JSON.stringify([projectKey, id])}`;
const inConversation = (page, kind, text) => page.locator(`#conversation-host[data-conversation="${kind}"]`).getByText(text, { exact: true }).first();

async function openTask(page, query) {
  await openCenteredSearch(page);
  await page.keyboard.type(query);
  await page.keyboard.press("Enter");
  await gone(page);
}

describe("from the keyboard", () => {
  it.each([
    ["workspace", "workspace"], ["workspace", "one"], ["project", "two"], ["projectTask", "workspace"],
  ])("opens in the middle of a %s page in the %s layout", async (kind, layout) => {
    await searching(async (page) => {
      await openCenteredSearch(page);
      expect(await isFocused(searchInput(page))).toBe(true);
      const dialog = await box(searchDialog(page));
      expect(Math.abs((dialog.left + dialog.right) / 2 - DESKTOP.width / 2)).toBeLessThan(2);
      expect(dialog.top).toBeGreaterThan(0);
      expect(dialog.bottom).toBeLessThanOrEqual(DESKTOP.height);
      expect(await page.evaluate(() => {
        const { left, top } = document.querySelector(".global-search-input").getBoundingClientRect();
        return document.elementFromPoint(left + 4, top + 4)?.closest(".global-search") !== null;
      })).toBe(true);
      await captureLayout(page, `search-centered-${kind}-${layout}.png`);
      await page.keyboard.press("Escape");
      await gone(page);
      expect(await navigations(page)).toEqual([]);
    }, { kind, layout });
  }, 40_000);

  it("answers ⌘K too, and stays with a terminal that has the focus", async () => {
    await searching(async (page) => {
      await openCenteredSearch(page, "Meta+k");
      await page.keyboard.press("Escape");
      await gone(page);
      await page.evaluate(() => {
        document.querySelector("#root").insertAdjacentHTML("beforeend", '<div class="xterm"><textarea id="terminal-input"></textarea></div>');
        document.querySelector("#terminal-input").focus();
      });
      await page.keyboard.press("Control+k");
      expect(await searchDialog(page).count()).toBe(0);
      expect(await isFocused(page.locator("#terminal-input"))).toBe(true);
    });
  }, 40_000);

  it("fits a phone", async () => {
    await searching(async (page) => {
      await openCenteredSearch(page);
      const dialog = await box(searchDialog(page));
      expect(dialog.left).toBeGreaterThanOrEqual(0);
      expect(dialog.right).toBeLessThanOrEqual(PHONE.width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(PHONE.width);
      await captureLayout(page, "search-centered-390.png");
    }, { size: PHONE });
  }, 40_000);
});

describe("a drafted message", () => {
  it("is kept, caret and all, when the search is closed or used", async () => {
    await searching(async (page) => {
      await openTask(page, "#41");
      const reply = page.getByPlaceholder(/reply to task/i);
      await reply.fill("Half a thought");
      await reply.evaluate((field) => field.setSelectionRange(5, 5));

      await openCenteredSearch(page);
      await captureLayout(page, "search-over-draft.png");
      await page.keyboard.type("manual");
      await page.keyboard.press("Escape");
      await gone(page);
      expect(await isFocused(reply)).toBe(true);
      expect(await reply.evaluate((field) => [field.value, field.selectionStart])).toEqual(["Half a thought", 5]);

      await openTask(page, "#77");
      await inConversation(page, "task", "Print the manual").waitFor();
      expect(await reply.inputValue()).toBe("");
      await openTask(page, "#41");
      await expect.poll(() => reply.inputValue()).toBe("Half a thought");
    }, { layout: "two" });
  }, 60_000);
});

describe("a result", () => {
  it.each([["shut", "workspace"], ["beside the page", "two"]])("opens on the device it belongs to, with the Inbox %s", async (_state, layout) => {
    await searching(async (page) => {
      await openCenteredSearch(page);
      await page.keyboard.type("quiet helper");
      expect(await page.locator(".global-search-row").filter({ hasText: "Quiet helper" }).innerText()).toContain("Laptop");
      await page.keyboard.press("Enter");
      await gone(page);
      await inConversation(page, "agent", "Checked on the laptop").waitFor();

      await openTask(page, "print manual");
      await inConversation(page, "task", "Print the manual").waitFor();
      expect(await chosenConversation(page)).toBe(taskKey(`${AWAY}/docs`, "laptop-task"));
      // A conversation opens beside the page, which stays where it was.
      expect(await navigations(page)).toEqual([]);

      await openCenteredSearch(page);
      await page.keyboard.type("docs laptop");
      await searchTab(page, "Projects").click();
      await page.locator(searchRowSelector("project", `${AWAY}/docs`)).click();
      await gone(page);
      await expect.poll(() => navigations(page)).toEqual([expect.objectContaining({ deviceId: AWAY, projectId: "docs" })]);

      await openCenteredSearch(page);
      await page.keyboard.type("release-notes");
      expect(await activeResult(page)).toBe(`workspaces/workspace:${AWAY}/release`);
      await page.keyboard.press("Enter");
      await gone(page);
      await expect.poll(async () => (await navigations(page)).at(-1)).toMatchObject({ deviceId: AWAY, workspaceId: "release" });
    }, { layout });
  }, 60_000);

  it("finds a task by its number, and says which tasks it has no copy of", async () => {
    await searching(async (page) => {
      await openCenteredSearch(page);
      await page.keyboard.type("#77");
      const numbers = page.locator(".global-search-row .global-search-number");
      expect(await numbers.allInnerTexts()).toEqual(["#77", "#770"]);
      expect(await page.locator(".global-search-note").innerText()).toBe("Tasks in 1 project aren't stored in this browser yet, so they aren't searched.");
    });
  }, 40_000);
});

describe("in the Inbox", () => {
  it.each([["a phone", PHONE], ["the desktop", DESKTOP]])("covers the width of the Inbox on %s and keeps the query between tabs", async (_name, size) => {
    await searching(async (page) => {
      const button = await showPanelSearch(page);
      await (size.hasTouch ? button.tap() : button.click());
      expect(await isFocused(searchInput(page))).toBe(true);
      const [panel, rail] = [await box(searchPanel(page)), await box(page.locator("#inbox-rail"))];
      expect(Math.abs(panel.left - rail.left)).toBeLessThanOrEqual(1);
      expect(Math.abs(panel.right - rail.right)).toBeLessThanOrEqual(1);
      expect(panel.bottom).toBeLessThanOrEqual(rail.bottom + 1);
      await page.keyboard.type("manual");
      await captureLayout(page, `search-inline-${size.width}.png`);
      for (const [name, count] of [["Agents", 0], ["Tasks", 2], ["Projects", 0], ["Workspaces", 0], ["All", 2]]) {
        const tab = searchTab(page, name);
        await (size.hasTouch ? tab.tap() : tab.click());
        expect(await page.locator("[data-search-row]").count(), name).toBe(count);
        expect(await searchInput(page).inputValue()).toBe("manual");
      }
      const task = page.locator("[data-search-row]").filter({ hasText: "Print the manual" });
      await (size.hasTouch ? task.tap() : task.click());
      await searchPanel(page).waitFor({ state: "hidden" });
      await inConversation(page, "task", "Print the manual").waitFor();
      expect(await chosenConversation(page)).toBe(taskKey(`${AWAY}/docs`, "laptop-task"));
    }, { size });
  }, 40_000);

  it("moves to the middle with its query and tab when the shortcut is pressed", async () => {
    await searching(async (page) => {
      await (await showPanelSearch(page)).click();
      await page.keyboard.type("build");
      await searchTab(page, "Projects").click();
      await openCenteredSearch(page);
      expect(await searchPanel(page).isVisible()).toBe(false);
      expect(await searchInput(page).inputValue()).toBe("build");
      expect(await isFocused(searchInput(page))).toBe(true);
      expect(await searchTab(page, "Projects").getAttribute("aria-selected")).toBe("true");
      expect(await page.locator(searchRowSelector("project", `${HERE}/build`)).count()).toBe(1);
      await page.keyboard.press("Escape");
      await gone(page);
      expect(await isFocused(page.locator(panelSearchSelector))).toBe(true);
    });
  }, 40_000);

  it("opens for a mouse that rests on its button for a second", async () => {
    await searching(async (page) => {
      const button = await showPanelSearch(page);
      await button.hover();
      await page.waitForTimeout(500);
      expect(await searchPanel(page).isVisible()).toBe(false);
      await searchPanel(page).waitFor({ timeout: 2000 });
      await page.keyboard.type("manual");
      expect(await page.locator("[data-search-row]").count()).toBe(2);
      expect(await navigations(page)).toEqual([]);
    });
  }, 40_000);
});
