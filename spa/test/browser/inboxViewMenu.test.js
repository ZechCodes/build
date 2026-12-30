import { expect, it } from "vitest";
import { groupedInboxModules, mountGroupedInbox } from "./groupedInboxSeed.mjs";
import { useLayoutSession } from "./layoutHarness.mjs";

const session = await useLayoutSession([], [Object.values(groupedInboxModules)]);
const focused = locator => locator.evaluate(el => document.activeElement === el);
const viewButton = page => page.locator(".inbox-view-button");
const items = page => page.locator(".inbox-views").getByRole("menuitemradio");

function withInbox(width, check) {
  const hasTouch = width < 500;
  return session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(3000);
    await mountGroupedInbox(page, basePath, hasTouch);
    await page.emulateMedia({ reducedMotion: "reduce" });
    if (width === 1280) await page.evaluate(() => window.__layoutModules.layout.setLayoutPreference("two"));
    await page.evaluate(() => document.fonts.ready);
    await check(page, hasTouch ? "tap" : "click");
  }, { width, height: 820, hasTouch });
}

it.each([1440, 1280, 390, 320])("opens over the exact same icon and word at %ipx", width =>
  withInbox(width, async (page, press) => {
    const button = viewButton(page);
    const toggle = page.locator(".inbox-view-toggle");
    const list = page.locator("#inbox-list");
    const arrow = button.locator("svg");
    const rows = items(page);
    for (const theme of ["light", "dark"]) {
      await page.evaluate(theme => window.__layoutModules.theme.applyTheme(theme), theme);
      for (const [current, next] of [["Inbox", "Projects"], ["Projects", "Inbox"]]) {
        const icon = await toggle.locator("svg").boundingBox();
        const word = await button.locator(".inbox-title-word").boundingBox();
        const before = await list.boundingBox();
        expect(await button.getAttribute("aria-expanded")).toBe("false");
        const down = await arrow.evaluate(el => getComputedStyle(el).transform);
        await button.locator(theme === "light" ? ".inbox-title-word" : "svg")[press]();
        expect(await rows.allInnerTexts()).toEqual([current, next]);
        expect(await rows.first().getAttribute("aria-checked")).toBe("true");
        expect(await rows.first().locator("svg").first().boundingBox()).toEqual(icon);
        expect(await rows.first().locator(".inbox-view-label").boundingBox()).toEqual(word);
        expect(await list.boundingBox()).toEqual(before);
        expect((await rows.last().boundingBox()).y).toBeGreaterThan(word.y);
        expect(await arrow.evaluate(el => getComputedStyle(el).transform)).not.toBe(down);
        await rows.first()[press]();
        expect(await list.getAttribute("data-view")).toBe(current.toLowerCase());
        expect(await focused(button)).toBe(true);
        await button[press]();
        await rows.last()[press]();
        await expect.poll(() => list.getAttribute("data-view")).toBe(next.toLowerCase());
        expect(await focused(button)).toBe(true);
      }
    }
    await toggle[press]();
    await expect.poll(() => list.getAttribute("data-view")).toBe("projects");
    expect(await button.getAttribute("aria-expanded")).toBe("false");
  }), 30_000);

it("navigates by keyboard, restores focus and tabs out to Filter", () => withInbox(1440, async page => {
  const button = viewButton(page);
  const rows = items(page);
  await button.press("ArrowUp");
  for (const [key, index] of [["ArrowDown", 0], ["End", 1], ["Home", 0], ["ArrowUp", 1]]) {
    expect(await focused(rows.nth(1 - index))).toBe(true);
    await page.keyboard.press(key);
    expect(await focused(rows.nth(index))).toBe(true);
  }
  await page.keyboard.press("Escape");
  expect(await focused(button)).toBe(true);
  expect(await rows.count()).toBe(0);
  for (const [key, view] of [["Enter", "projects"], ["Space", "inbox"]]) {
    await page.keyboard.press(key);
    expect(await focused(rows.first())).toBe(true);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press(key);
    await expect.poll(() => page.locator("#inbox-list").getAttribute("data-view")).toBe(view);
    expect(await focused(button)).toBe(true);
  }
  await button.press("ArrowDown");
  await page.keyboard.press("Shift+Tab");
  expect(await focused(button)).toBe(true);
  expect(await rows.count()).toBe(0);
  await button.press("ArrowDown");
  await page.keyboard.press("Tab");
  expect(await rows.count()).toBe(0);
  expect(await focused(page.locator("[data-inbox-filter-open]"))).toBe(true);
}));

it("dismisses on outside press and shares the header with every other surface", () => withInbox(1440, async page => {
  const button = viewButton(page);
  await button.click();
  await page.mouse.click(5, 5);
  expect(await items(page).count()).toBe(0);
  for (const selector of ["[data-inbox-filter-open]", "[data-inbox-search]", "#inbox-add button", "[data-layout-menu]"]) {
    const tool = page.locator("#inbox-header").locator(selector);
    await button.click();
    await tool.click();
    expect(await button.getAttribute("aria-expanded")).toBe("false");
    expect(await tool.getAttribute("aria-expanded")).toBe("true");
    await button.click();
    expect(await tool.getAttribute("aria-expanded")).toBe("false");
    expect(await button.getAttribute("aria-expanded")).toBe("true");
    await page.keyboard.press("Escape");
  }
  expect(await page.locator("#inbox-list").getAttribute("data-view")).toBe("inbox");
}));

it("keeps a clickable menu when native window controls leave only an icon and chevron", () =>
  withInbox(1280, async page => {
    await page.evaluate(() => {
      document.documentElement.dataset.windowControlsOverlay = "";
      document.documentElement.style.setProperty("--window-controls-x", "84px");
    });
    const button = viewButton(page);
    await button.locator(".inbox-title").waitFor({ state: "hidden" });
    expect(await button.getAttribute("aria-label")).toBe("Inbox");
    await button.click();
    expect(await items(page).allInnerTexts()).toEqual(["Inbox", "Projects"]);
    await items(page).last().click();
    await expect.poll(() => button.getAttribute("aria-label")).toBe("Projects");
  }));
