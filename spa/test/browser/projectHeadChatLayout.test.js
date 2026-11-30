import { expect, it } from "vitest";
import { captureLayout, withLayoutPage } from "./layoutHarness.mjs";
import { mountProjectsFace } from "./projectsFaceSeed.mjs";

// #1215: Chat stands first in the project head's actions, the Projects face's
// side insets are about half of #514's, and a narrow rail truncates the name
// rather than wrapping or overflowing the buttons.
const BUILD = '.inbox-project[data-project="projects-review/build"]';

async function headGeometry(page) {
  return page.locator(BUILD).evaluate((block) => {
    const box = (node) => {
      const { x, y, width, height, right, bottom } = node.getBoundingClientRect();
      return { x, y, width, height, right, bottom };
    };
    const head = block.querySelector(".inbox-project-head");
    const name = head.querySelector(".inbox-project-name");
    const list = document.querySelector("#inbox-list");
    const actions = [...head.querySelector(".inbox-project-actions").children];
    const row = block.querySelector(".inbox-entry.active");
    const bar = getComputedStyle(row, "::before");
    return {
      list: box(list), listOverflow: list.scrollWidth - list.clientWidth,
      head: box(head), headOverflow: head.scrollWidth - head.clientWidth,
      name: box(name), nameTruncated: name.scrollWidth > name.clientWidth,
      foldGlyph: box(head.querySelector(".inbox-fold svg")),
      actions: actions.map((button) => ({ className: button.className, label: button.getAttribute("aria-label"),
        ...box(button), glyph: box(button.querySelector("svg")) })),
      bar: { row: box(row), left: bar.left, width: bar.width },
    };
  });
}

async function revealHeadActions(page) {
  await page.locator(`${BUILD} .inbox-project-head`).hover();
  await page.waitForFunction((selector) =>
    getComputedStyle(document.querySelector(`${selector} .inbox-project-actions`)).opacity === "1", BUILD);
}

it("puts Chat first in the head's actions at the halved side insets (#1215)", async () => {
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
    await page.evaluate(() => document.documentElement.style.setProperty("--inbox-rail", "320px"));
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
    expect(geometry.head.height).toBeLessThan(40);
    await captureLayout(page, "project-head-chat-320.png");
  }, { width: 1280, height: 800 });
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
