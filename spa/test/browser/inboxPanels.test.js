import { useWebKitButtonFocus } from "./webkitButtonFocus.mjs";
import { describe, expect, it } from "vitest";
import {
  clearInboxFilter, closeInboxFilters, groupInboxBy, inboxFilterPress, openInboxFilters, toggleInboxFilter,
} from "./inboxGrouping.mjs";
import { disposeInboxLayout, inboxLayoutModules, LAYOUT_DEVICE, mountInboxLayout, showInboxLayoutFace } from "./inboxLayoutSeed.mjs";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";

// The filter panel over a real Inbox: what it covers, how its selectors sit at
// each width, and what a real mouse or finger does to it.
const session = await useLayoutSession([], [Object.values(inboxLayoutModules)]);

const panel = (page) => page.locator(".inbox-filter-panel");
const opener = (page) => page.locator("[data-inbox-filter-open]");
const scroller = "#inbox-list > .inbox-scroll";
const projectKey = (id) => `${LAYOUT_DEVICE}/${id}`;
const onInbox = (check, { width, height = 820, hasTouch = false }) => session.withPage(async ({ page, basePath }) => {
  page.setDefaultTimeout(6000);
  await mountInboxLayout(page, basePath);
  await showInboxLayoutFace(page, "inbox");
  await check(page);
  await disposeInboxLayout(page);
}, { width, height, hasTouch });

const box = (locator) => locator.evaluate((element) => element.getBoundingClientRect().toJSON());
/** Where every row stands, and how far the list is scrolled. */
const listState = (page) => page.evaluate((selector) => ({
  rows: [...document.querySelectorAll("#inbox-list .conversation-row")].map((row) => row.getBoundingClientRect().toJSON()),
  top: document.querySelector(selector).scrollTop,
}), scroller);
/** The selectors by the row they stand in, left to right. */
const selectorRows = (page) => page.locator(".inbox-filter-row").evaluate((row) => {
  const rows = new Map();
  for (const child of row.children) {
    const top = Math.round(child.getBoundingClientRect().top);
    rows.set(top, [...(rows.get(top) || []), child.dataset.inboxFilter]);
  }
  return [...rows.values()];
});
/** The distinct sizes of the three fields, and how many lines they stand on. */
const selectorFit = (page) => page.locator(".inbox-filter-row").evaluate((row) => {
  const fields = [...row.querySelectorAll(":scope > select, .fmenu-press")].map((field) => field.getBoundingClientRect());
  const distinct = (side) => new Set(fields.map((field) => Math.round(field[side]))).size;
  return { heights: distinct("height"), lines: distinct("top") };
});
/** Selectors whose words do not fit. */
const clippedSelectors = (page) => page.locator(".inbox-filter-row").evaluate((row) => {
  const context = document.createElement("canvas").getContext("2d");
  const selects = [...row.querySelectorAll(":scope > select")].filter((select) => {
    const style = getComputedStyle(select);
    context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    return context.measureText(select.selectedOptions[0].text).width
      > select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  }).map((select) => select.selectedOptions[0].text);
  const presses = [...row.querySelectorAll(".fmenu-press-label > *")].filter((label) => label.scrollWidth > label.clientWidth)
    .map((label) => label.textContent);
  return [...selects, ...presses];
});

/** How a selector's field is drawn, apart from its border. */
const fieldFace = (locator) => locator.evaluate((element) => {
  const { backgroundColor, backgroundImage } = getComputedStyle(element);
  return { backgroundColor, backgroundImage };
});

const TWO_ROWS = [["project"], ["kind", "device"]];
const ONE_ROW = [["project", "kind", "device"]];

describe("WebKit button focus", () => {
  const touch = { width: 390, height: 844, hasTouch: true };

  it("keeps filters open after tapping the count or panel padding", async () => {
    await onInbox(async (page) => {
      await opener(page).tap();
      await panel(page).locator("[data-inbox-filter-count]").tap();
      expect(await panel(page).isVisible()).toBe(true);
      await panel(page).tap({ position: { x: 5, y: 5 } });
      expect(await panel(page).isVisible()).toBe(true);
      await page.locator("#inbox-rail").focus();
      expect(await panel(page).isVisible()).toBe(false);
    }, touch);
  }, 40_000);

  it.each(["project", "device"])("keeps the %s search caret on a disabled Clear tap", async (name) => {
    await onInbox(async (page) => {
      await useWebKitButtonFocus(page);
      await opener(page).tap();
      await inboxFilterPress(page, name).tap();
      const menu = panel(page).locator(`[data-filter-menu="${name}"]`);
      const input = menu.locator(".fmenu-search");
      await input.fill("xyz");
      await input.evaluate((field) => field.setSelectionRange(1, 1));
      const clear = menu.getByRole("button", { name: "Clear" });
      expect(await clear.isDisabled()).toBe(true);
      // A finger can land on a disabled control even though Playwright won't tap it.
      const rect = await box(clear);
      await page.touchscreen.tap(rect.x + rect.width / 2, rect.y + rect.height / 2);
      expect(await panel(page).isVisible()).toBe(true);
      expect(await input.evaluate((field) => field === document.activeElement)).toBe(true);
      await page.keyboard.type("a");
      expect(await input.inputValue()).toBe("xayz");
    }, touch);
  }, 40_000);

  it("keeps Inbox Search focused after tapping panel padding", async () => {
    await onInbox(async (page) => {
      await useWebKitButtonFocus(page);
      await page.locator("[data-inbox-search]").tap();
      const search = page.locator(".inbox-search-panel");
      await search.tap({ position: { x: 5, y: 5 } });
      expect(await search.isVisible()).toBe(true);
      expect(await search.locator("input:focus").count()).toBe(1);
    }, touch);
  }, 40_000);

  it("keeps a split menu open after tapping its padding", async () => {
    await onInbox(async (page) => {
      const caret = page.locator("#inbox-add .caret");
      await caret.focus();
      await page.keyboard.press("ArrowDown");
      await page.locator("#inbox-add .splitmenu").tap({ position: { x: 3, y: 30 } });
      expect(await caret.getAttribute("aria-expanded")).toBe("true");
    }, touch);
  }, 40_000);

  it.each(["project", "device"])("opens the %s list on the first tap and accepts a choice", async (name) => {
    await onInbox(async (page) => {
      await useWebKitButtonFocus(page);
      await opener(page).tap();
      const press = inboxFilterPress(page, name);
      await press.tap();
      expect(await press.getAttribute("aria-expanded")).toBe("true");
      const option = panel(page).locator(".fmenu-row:visible").first();
      await option.tap();
      await expect.poll(() => option.getAttribute("aria-selected")).toBe("true");
      if (name === "device") {
        await inboxFilterPress(page, "project").tap();
        expect(await press.getAttribute("aria-expanded")).toBe("false");
      }
      await inboxFilterPress(page, "project").tap();
      const type = panel(page).getByRole("combobox", { name: "Type" });
      await type.tap();
      await type.selectOption("task");
      await expect.poll(() => type.inputValue()).toBe("task");
      await panel(page).getByRole("button", { name: "Reset" }).tap();
      await expect.poll(() => type.inputValue()).toBe("");
      await expect.poll(() => press.innerText()).toBe(name === "device" ? "All Devices" : "All Projects");
      expect(await panel(page).isVisible()).toBe(true);
    }, touch);
  }, 40_000);

  it.each(["filter", "search"])("toggles %s by touch and switches panels", async (name) => {
    await onInbox(async (page) => {
      await useWebKitButtonFocus(page);
      const search = page.locator("[data-inbox-search]");
      const [first, other] = name === "filter" ? [opener(page), search] : [search, opener(page)];
      await first.tap();
      expect(await first.getAttribute("aria-expanded")).toBe("true");
      await first.tap();
      expect(await first.getAttribute("aria-expanded")).toBe("false");
      await first.tap();
      await other.tap();
      expect(await first.getAttribute("aria-expanded")).toBe("false");
      expect(await other.getAttribute("aria-expanded")).toBe("true");
    }, touch);
  }, 40_000);

  it("still dismisses on Tab, focus on the rail, and an outside press", async () => {
    await onInbox(async (page) => {
      await useWebKitButtonFocus(page);
      await opener(page).tap();
      await panel(page).getByRole("button", { name: "Reset" }).focus();
      await page.keyboard.press("Tab");
      expect(await panel(page).isVisible()).toBe(false);
      await opener(page).tap();
      await page.locator("#inbox-rail").focus();
      expect(await panel(page).isVisible()).toBe(false);
      await opener(page).tap();
      await page.locator("#inbox-header h2").tap();
      expect(await panel(page).isVisible()).toBe(false);
    }, touch);
  }, 40_000);

  it("closes a split menu when tapping its caret with a row focused", async () => {
    await onInbox(async (page) => {
      await useWebKitButtonFocus(page);
      const caret = page.locator("#inbox-add .caret");
      await caret.focus();
      await page.keyboard.press("ArrowDown");
      expect(await caret.getAttribute("aria-expanded")).toBe("true");
      await caret.tap();
      expect(await caret.getAttribute("aria-expanded")).toBe("false");
      expect(await caret.evaluate((button) => button === document.activeElement)).toBe(true);
    }, touch);
  }, 40_000);
});

describe.each([
  { name: "a phone", width: 390, height: 844, hasTouch: true, rows: TWO_ROWS },
  { name: "a wide phone", width: 420, height: 900, hasTouch: true, rows: TWO_ROWS },
  { name: "a narrow column", width: 1000, rows: TWO_ROWS },
  { name: "a wide window", width: 1440, rows: ONE_ROW },
])("on $name", ({ width, height = 820, hasTouch = false, rows }) => {
  it("covers the top of the list without moving it", async () => {
    await onInbox(async (page) => {
      // A short window, so that there is something to scroll.
      await page.setViewportSize({ width, height: 300 });
      await expect.poll(() => page.locator(scroller).evaluate((node) => node.scrollHeight - node.clientHeight)).toBeGreaterThan(60);
      await page.locator(scroller).evaluate((node) => { node.scrollTop = 60; });
      const before = await listState(page);
      expect(before.top).toBeGreaterThan(0);
      await (hasTouch ? opener(page).tap() : opener(page).click());
      await panel(page).waitFor();
      expect(await listState(page)).toEqual(before);
      const [over, rail, header] = [await box(panel(page)), await box(page.locator("#inbox-rail")), await box(page.locator("#inbox-header"))];
      expect(Math.abs(over.left - rail.left)).toBeLessThanOrEqual(1);
      expect(Math.abs(over.right - rail.right)).toBeLessThanOrEqual(1);
      expect(over.top).toBeGreaterThanOrEqual(header.bottom - 1);
      await page.keyboard.press("Escape");
      expect(await panel(page).isVisible()).toBe(false);
      expect(await listState(page)).toEqual(before);
    }, { width, height, hasTouch });
  }, 40_000);

  it("reads its three selectors whole, in order and without visible labels", async () => {
    await onInbox(async (page) => {
      await openInboxFilters(page);
      expect(await clippedSelectors(page)).toEqual([]);
      expect(await selectorRows(page)).toEqual(rows);
      expect(await selectorFit(page)).toEqual({ heights: 1, lines: rows.length });
      expect(await panel(page).locator("label").count()).toBe(0);
      for (const [role, name] of [["button", /^Projects/], ["combobox", "Type"], ["button", /^Devices/]]) {
        expect(await panel(page).getByRole(role, { name }).count(), String(name)).toBe(1);
      }
      await captureLayout(page, `inbox-filters-${width}.png`);
      await inboxFilterPress(page, "project").click();
      const [list, over] = [await box(panel(page).locator('[data-inbox-filter="project"] .fmenu-pop')), await box(panel(page))];
      expect(list.left).toBeGreaterThanOrEqual(over.left);
      expect(list.right).toBeLessThanOrEqual(over.right);
      await captureLayout(page, `inbox-filters-projects-${width}.png`);
      await page.keyboard.press("Escape");
      expect(await panel(page).isVisible()).toBe(true);
      await page.keyboard.press("Escape");
      expect(await panel(page).isVisible()).toBe(false);
      expect(await opener(page).evaluate((button) => document.activeElement === button)).toBe(true);
    }, { width, height, hasTouch });
  }, 40_000);
});

it("restores the selected grouping and list after a reload", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountInboxLayout(page, basePath);
    await groupInboxBy(page, "projects");
    await page.reload();
    await mountInboxLayout(page, basePath);
    expect(await page.getByRole("button", { name: "Switch to Inbox", exact: true }).isVisible()).toBe(true);
    expect(await page.locator("#inbox-header").getByRole("heading", { name: "Projects", level: 2 }).isVisible()).toBe(true);
    expect(await page.locator("#inbox-list").getAttribute("data-view")).toBe("projects");
    await disposeInboxLayout(page);
  }, { width: 1440, height: 820 });
}, 40_000);

it("narrows by several projects, names them, and clears them all", async () => {
  await onInbox(async (page) => {
    const count = panel(page).locator("[data-inbox-filter-count]");
    const projects = inboxFilterPress(page, "project");
    await openInboxFilters(page);
    expect(await count.innerText()).toBe("6 conversations");
    expect(await projects.innerText()).toBe("All Projects");
    const atRest = await fieldFace(projects);
    expect(atRest.backgroundImage).toContain("gradient");
    await projects.hover();
    expect(await fieldFace(projects)).toEqual(atRest);
    await toggleInboxFilter(page, "project", projectKey("live-project"));
    expect(await projects.innerText()).toBe("Build");
    expect(await count.innerText()).toBe("3 conversations");
    await toggleInboxFilter(page, "project", projectKey("quiet-project"));
    expect(await projects.textContent().then((text) => text.trim())).toBe("Build & 1 more");
    const more = projects.locator(".fmenu-press-more");
    expect((await box(more)).right).toBeLessThanOrEqual((await box(projects.locator(".fmenu-press-label"))).right + 0.5);
    expect(await clippedSelectors(page)).toEqual([]);
    expect(await count.innerText()).toBe("6 conversations");
    await panel(page).getByRole("combobox", { name: "Type" }).selectOption("task");
    expect(await count.innerText()).toBe("2 conversations");
    await toggleInboxFilter(page, "device", LAYOUT_DEVICE);
    expect(await inboxFilterPress(page, "device").innerText()).toBe("This computer");
    await captureLayout(page, "inbox-filters-chosen.png");

    await clearInboxFilter(page, "project");
    expect(await projects.innerText()).toBe("All Projects");
    await panel(page).getByRole("button", { name: "Reset" }).click();
    await expect.poll(() => inboxFilterPress(page, "device").innerText()).toBe("All Devices");
    expect(await count.innerText()).toBe("6 conversations");
    expect(await panel(page).isVisible()).toBe(true);
    await closeInboxFilters(page);
  }, { width: 1440 });
}, 40_000);

// Give both lists more choices than will fit above a phone keyboard.
async function addDevices(page) {
  await page.evaluate(async () => {
    const { app, cache, feed } = window.__layoutModules;
    for (let i = 1; i <= 8; i++) {
      const deviceId = `computer-${i}`;
      app.App.devices.push({ id: deviceId, name: `Laptop ${i}` });
      const project = { id: "notes", project_id: "notes", name: `Notes ${i}`, deviceId, projectKey: `${deviceId}/notes` };
      await cache.writeCached({ deviceId, entityId: "", kind: "projects" }, [project]);
    }
    await cache.writeCached(cache.DEVICES_ADDRESS, app.App.devices);
    await feed.startFeed();
  });
}

// WebKit can pan the visual viewport to the focused field without resizing
// the layout viewport. The phone bar and the floating Inbox clip it further.
async function setKeyboard(page, height, offsetTop) {
  await page.evaluate(({ height, offsetTop }) => {
    const viewport = window.visualViewport;
    Object.defineProperty(viewport, "height", { configurable: true, value: height });
    viewport.dispatchEvent(new Event("resize"));
    Object.defineProperty(viewport, "offsetTop", { configurable: true, value: offsetTop });
    viewport.dispatchEvent(new Event("scroll"));
  }, { height, offsetTop });
}

for (const name of ["device", "project"]) {
  it.each([
    { width: 390, height: 844, seen: 350, offset: 10 },
    { width: 844, height: 390, seen: 160, offset: 56 },
    { width: 820, height: 1180, seen: 500, offset: 148 },
    { width: 1180, height: 820, seen: 390, offset: 15 },
  ])(`keeps the ${name} list tappable above the keyboard at $width×$height`, async ({ width, height, seen, offset }) => {
    await onInbox(async (page) => {
      await addDevices(page);
      await opener(page).tap();
      const press = inboxFilterPress(page, name);
      const menu = panel(page).locator(`[data-filter-menu="${name}"]`);
      const pop = menu.locator(".fmenu-pop");
      const options = menu.getByRole("option");
      const focused = () => menu.locator(".fmenu-search:focus").count();
      await press.tap();
      expect(await focused()).toBe(1);
      await setKeyboard(page, seen, offset);
      await page.evaluate(() => window.__layoutModules.feed.deliverFeed());
      expect(await focused()).toBe(1);

      const rail = await box(page.locator("#inbox-rail"));
      const bottom = Math.min(rail.bottom, offset + seen);
      const first = await box(options.first());
      expect(first.bottom).toBeLessThanOrEqual(bottom);
      expect((await box(menu.locator(".fmenu-rows"))).height).toBeGreaterThanOrEqual(first.height);
      expect((await box(pop)).top).toBeGreaterThanOrEqual(Math.max(rail.top, offset));
      expect((await box(pop)).bottom).toBeLessThanOrEqual(bottom);
      expect((await box(press)).top).toBeGreaterThanOrEqual(Math.max(rail.top, offset));

      await options.first().tap();
      await options.nth(1).tap();
      await expect.poll(() => menu.locator('[aria-selected="true"]').count()).toBe(2);
      expect(await focused()).toBe(1);
      await press.tap();
      expect(await pop.isVisible()).toBe(false);

      await setKeyboard(page, height, 0);
      await press.tap();
      await page.keyboard.press("Escape");
      expect(await press.evaluate((button) => button === document.activeElement)).toBe(true);
      await press.tap();
      await opener(page).tap();
      expect(await panel(page).isVisible()).toBe(false);
      expect(await press.getAttribute("aria-expanded")).toBe("false");
    }, { width, height, hasTouch: true });
  }, 40_000);
}

it("switches lists by touch while the keyboard has lifted the panel", async () => {
  await onInbox(async (page) => {
    await opener(page).tap();
    const devices = inboxFilterPress(page, "device");
    const projects = inboxFilterPress(page, "project");
    await devices.tap();
    // The keyboard can resize before Safari pans to the field.
    await setKeyboard(page, 160, 0);
    const first = panel(page).locator(".fmenu-pop:visible .fmenu-row").first();
    expect((await box(first)).bottom).toBeLessThanOrEqual(160);
    await setKeyboard(page, 160, 56);
    // Blurring search can lower the keyboard between mousedown and click.
    await panel(page).evaluate((panel) => {
      panel.addEventListener("focusout", (event) => {
        if (!event.target.matches(".fmenu-search")) return;
        delete visualViewport.height;
        delete visualViewport.offsetTop;
        visualViewport.dispatchEvent(new Event("resize"));
      });
    });
    await projects.tap();
    expect(await devices.getAttribute("aria-expanded")).toBe("false");
    expect(await projects.getAttribute("aria-expanded")).toBe("true");
    expect(await panel(page).locator(".fmenu-search:focus").count()).toBe(1);
    await setKeyboard(page, 160, 56);
    await projects.tap();
    expect(await projects.getAttribute("aria-expanded")).toBe("false");
  }, { width: 844, height: 390, hasTouch: true });
}, 40_000);

describe("a mouse", () => {
  it("opens the panel only after resting a second, and can move into it", async () => {
    await onInbox(async (page) => {
      await opener(page).hover();
      await page.waitForTimeout(600);
      expect(await panel(page).isVisible()).toBe(false);
      await page.locator("#inbox-list").hover({ position: { x: 100, y: 300 } });
      await page.waitForTimeout(900);
      expect(await panel(page).isVisible()).toBe(false);

      await opener(page).hover();
      await panel(page).waitFor({ timeout: 2000 });
      const over = await box(panel(page));
      await page.mouse.move(over.left + 40, over.top + 20, { steps: 8 });
      await page.waitForTimeout(600);
      expect(await panel(page).isVisible()).toBe(true);
      expect(await panel(page).locator("[data-inbox-filter-count]").innerText()).toBe("6 conversations");
      await page.mouse.move(over.left + 40, over.bottom + 60, { steps: 4 });
      await panel(page).waitFor({ state: "hidden", timeout: 2000 });
    }, { width: 1440 });
  }, 40_000);

  it("shows one menu at a time across the row", async () => {
    await onInbox(async (page) => {
      const layoutButton = page.locator("#inbox-header [data-layout-menu]");
      const addButton = page.locator("#inbox-add .caret");
      await opener(page).click();
      await layoutButton.click();
      expect([await panel(page).isVisible(), await page.locator(".layout-menu").count()]).toEqual([false, 1]);
      await page.keyboard.press("Escape");
      await page.locator("#inbox-list").hover({ position: { x: 100, y: 300 } });
      await layoutButton.hover();
      await page.locator(".layout-menu").waitFor({ timeout: 2500 });
      await addButton.hover();
      await page.locator("#inbox-add .splitmenu [data-inbox-create]").first().waitFor({ timeout: 2500 });
      expect(await page.locator(".layout-menu").count()).toBe(0);
    }, { width: 1440 });
  }, 40_000);
});
