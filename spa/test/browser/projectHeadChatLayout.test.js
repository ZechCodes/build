import { expect, it } from "vitest";
import { captureLayout, withLayoutPage } from "./layoutHarness.mjs";
import { mountProjectsFace } from "./projectsFaceSeed.mjs";

// Chat stands first of the project head's buttons. The Projects face's
// side insets are about half of #514's, and a narrow rail
// truncates the name rather than wrapping or overflowing the buttons.
const BUILD = '.inbox-project[data-project="projects-review/build"]';

async function headGeometry(page) {
  return page.locator(BUILD).evaluate((block) => {
    const box = (node) => {
      const { x, y, width, height, right, bottom } = node.getBoundingClientRect();
      return { x, y, width, height, right, bottom };
    };
    // Painted and clickable: no ancestor fades it out or turns off its pointer.
    const shown = (node) => {
      for (let at = node; at && at !== block; at = at.parentElement) {
        const style = getComputedStyle(at);
        if (style.opacity !== "1" || style.visibility !== "visible" || style.display === "none") return false;
      }
      return getComputedStyle(node).pointerEvents !== "none";
    };
    const head = block.querySelector(".inbox-project-head");
    const name = head.querySelector(".inbox-project-name");
    const list = document.querySelector("#inbox-list");
    const actions = [...head.querySelectorAll(".inbox-project-chat, .inbox-project-hide, .inbox-project-create")];
    const row = block.querySelector(".inbox-entry.active");
    const bar = getComputedStyle(row, "::before");
    return {
      list: box(list), listOverflow: list.scrollWidth - list.clientWidth,
      head: box(head), headOverflow: head.scrollWidth - head.clientWidth,
      name: box(name), nameTruncated: name.scrollWidth > name.clientWidth,
      foldGlyph: box(head.querySelector(".inbox-fold svg")),
      actions: actions.map((button) => ({ className: button.className, label: button.getAttribute("aria-label"),
        ...box(button), glyph: box(button.querySelector("svg")), shown: shown(button) })),
      bar: { row: box(row), left: bar.left, width: bar.width },
    };
  });
}

async function revealHeadActions(page) {
  await page.locator(`${BUILD} .inbox-project-head`).hover();
  await waitForHeadActionsOpacity(page, "1");
}

async function waitForHeadActionsOpacity(page, opacity) {
  await page.waitForFunction(({ selector, opacity }) => {
    const head = document.querySelector(selector);
    return [".inbox-project-chat", ".inbox-project-actions"].every((action) => {
      const element = head?.querySelector(action);
      return element && getComputedStyle(element).opacity === opacity;
    });
  }, { selector: `${BUILD} .inbox-project-head`, opacity });
}

it("reveals Chat on hover and keyboard focus while keeping its slot reserved", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountProjectsFace(page, basePath);
    const resting = await headGeometry(page);
    const [chat, hide, create] = resting.actions;
    expect(chat.className).toContain("inbox-project-chat");
    expect(chat.shown).toBe(false);
    expect([hide.shown, create.shown]).toEqual([false, false]);
    const chats = await page.locator(".inbox-project-chat").evaluateAll((buttons) => buttons.map((button) =>
      getComputedStyle(button).pointerEvents));
    expect(chats).toEqual(["none", "none", "none", "none"]);
    await captureLayout(page, "project-head-chat-at-rest.png");
    await revealHeadActions(page);
    const hovered = await headGeometry(page);
    expect(hovered.actions.map((action) => action.shown)).toEqual([true, true, true]);
    // Hidden actions keep their space, so nothing moves.
    expect(hovered.actions.map(({ x, y }) => ({ x, y }))).toEqual(resting.actions.map(({ x, y }) => ({ x, y })));
    expect(hovered.name).toEqual(resting.name);
    await captureLayout(page, "project-head-chat-hovered.png");
    await page.mouse.move(0, 0);
    await waitForHeadActionsOpacity(page, "0");
    expect((await headGeometry(page)).actions[0]).toMatchObject({ x: chat.x, shown: false });
    const head = page.locator(`${BUILD} .inbox-project-head`);
    await head.locator(".inbox-project-name").focus();
    await page.keyboard.press("Tab");
    expect(await head.locator(".inbox-project-chat").evaluate((button) => button === document.activeElement)).toBe(true);
    await waitForHeadActionsOpacity(page, "1");
    expect((await headGeometry(page)).actions.map((action) => action.shown)).toEqual([true, true, true]);

    await head.locator(".inbox-project-chat").blur();
    await waitForHeadActionsOpacity(page, "0");
    const setCachedStatus = (status) => page.evaluate((status) => {
      const { app, cache } = window.__layoutModules;
      return cache.writeCached(cache.DEVICES_ADDRESS, app.App.devices.map((device) => ({ ...device, status })));
    }, status);
    await setCachedStatus("offline");
    const block = page.locator(BUILD);
    const offline = block.locator(".inbox-project-device").getByText("Offline", { exact: true });
    const workspaceMark = block.locator('[data-key="workspace:projects-review/build-live"] .inbox-away');
    await offline.waitFor();
    await workspaceMark.waitFor();
    await captureLayout(page, "project-device-offline.png");
    await setCachedStatus("online");
    await offline.waitFor({ state: "detached" });
    await workspaceMark.waitFor({ state: "detached" });
    expect(await block.evaluate((element) => element.matches(".inbox-offline"))).toBe(false);
    await captureLayout(page, "project-device-online.png");
  }, { width: 1280, height: 800 });
}, 60_000);

it("puts Chat first of the head's buttons at the halved side insets (#1215)", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountProjectsFace(page, basePath);
    await revealHeadActions(page);
    const geometry = await headGeometry(page);
    expect(geometry.actions.map((action) => action.className.split(" ").find((name) => name.startsWith("inbox-project-"))))
      .toEqual(["inbox-project-chat", "inbox-project-hide", "inbox-project-create"]);
    expect(geometry.actions[0].label).toBe("Chat");
    const [chat, hide, create] = geometry.actions;
    expect(chat.right).toBeLessThanOrEqual(hide.x);
    for (const action of geometry.actions) {
      // Touch targets keep #514's size; glyphs match their neighbours.
      expect(action.width, action.className).toBeGreaterThanOrEqual(30);
      expect(action.height, action.className).toBeGreaterThanOrEqual(24);
      expect(action.glyph.width, action.className).toBe(16);
      expect(action.glyph.height, action.className).toBe(16);
      expect(action.y, action.className).toBe(chat.y);
    }
    // Before #1215: chevron glyph 19px in from the band, last glyph 38px from
    // its right edge. After: 15px and 19px.
    expect(geometry.foldGlyph.x - geometry.list.x).toBe(15);
    expect(geometry.list.right - create.glyph.right).toBe(19);
    // The selected row keeps its accent bar on the band's left edge.
    expect(geometry.bar).toMatchObject({ left: "0px", width: "3px" });
    expect(geometry.bar.row.x).toBe(geometry.list.x);
    await captureLayout(page, "project-head-chat-desktop.png");
  }, { width: 1280, height: 800 });
}, 60_000);

it("truncates a long project name in a 320px inbox without wrapping the head's buttons (#1215)", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountProjectsFace(page, basePath,
      { buildName: "An exceptionally long project name that cannot possibly fit the rail" });
    // The docked panel is a share of the window; hold it at a narrow 320px,
    // and measure once the shell's columns have moved there.
    await page.evaluate(() => {
      const shell = document.querySelector("#shell");
      shell.style.setProperty("--side-space", "320px");
      void shell.offsetWidth;
      return Promise.all(shell.getAnimations().map((moving) => moving.finished.catch(() => {})));
    });
    const resting = await headGeometry(page);
    expect(resting.actions[0].shown).toBe(false);
    expect(resting.nameTruncated).toBe(true);
    expect(resting.headOverflow).toBe(0);
    await revealHeadActions(page);
    const geometry = await headGeometry(page);
    expect(Math.round(geometry.list.width)).toBe(320);
    expect(geometry.nameTruncated).toBe(true);
    expect(geometry.headOverflow).toBe(0);
    expect(geometry.listOverflow).toBe(0);
    const [chat, hide, create] = geometry.actions;
    for (const action of geometry.actions) {
      expect(action.y, action.className).toBe(chat.y);
      expect(action.x, action.className).toBeGreaterThanOrEqual(geometry.name.right);
      expect(action.right, action.className).toBeLessThanOrEqual(geometry.head.right);
    }
    expect(chat.right).toBeLessThanOrEqual(hide.x);
    expect(hide.right).toBeLessThanOrEqual(create.x);
    expect(chat.x).toBe(resting.actions[0].x);
    expect(geometry.name).toEqual(resting.name);
    expect(geometry.head.height).toBeLessThan(40);
    await captureLayout(page, "project-head-chat-320.png");
  }, { width: 1280, height: 800 });
}, 60_000);

it("shows Chat at rest alongside Hide and New workspace on touch", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountProjectsFace(page, basePath);
    expect(await page.evaluate(() => matchMedia("(hover: none)").matches)).toBe(true);
    expect((await headGeometry(page)).actions.map((action) => action.shown)).toEqual([true, true, true]);
  }, { width: 390, height: 760, hasTouch: true });
}, 60_000);

it("draws a project whose only row was its quiet agent as a bare head, no taller than a folded block (#1215)", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountProjectsFace(page, basePath);
    await page.locator('.inbox-project[data-project="projects-review/zulu"] .inbox-fold').click();
    await page.locator('.inbox-project.inbox-folded[data-project="projects-review/zulu"]').waitFor();
    const heights = await page.locator(".inbox-project").evaluateAll((blocks) => Object.fromEntries(blocks.map((block) =>
      [block.dataset.project, { block: block.getBoundingClientRect().height,
        head: block.querySelector(".inbox-project-head").getBoundingClientRect().height,
        rows: block.querySelector(".inbox-project-rows").getBoundingClientRect().height,
        chat: !!block.querySelector(".inbox-project-chat") }])));
    const bare = heights["projects-review/bravo"];
    const folded = heights["projects-review/zulu"];
    expect(bare).toMatchObject({ rows: 0, chat: true });
    expect(bare.head).toBe(folded.head);
    expect(bare.block).toBe(folded.block);
  }, { width: 1280, height: 800 });
}, 60_000);
