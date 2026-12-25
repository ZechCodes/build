// The three shapes of the message composer (#576), on the production chat, task
// conversation and task page: open, one full line for a draft, and one row.
import { expect, it } from "vitest";
import { COLLAPSE_DELAY_MS } from "../../src/core/composerExpansion.js";
import { chatMenuModuleGroups, mountChatMenu, settled } from "./chatMenuSeed.mjs";
import { installClock, passCollapseDelay } from "./composerCollapse.mjs";
import { useLayoutSession } from "./layoutHarness.mjs";
import { mountTask } from "./taskCommentPageFixture.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { mountTaskReply, taskReplyModules } from "./taskReplyFixture.mjs";

const session = await useLayoutSession([], [...chatMenuModuleGroups.map(Object.values), Object.values(taskReplyModules)]);
const taskPage = await useLayoutSession([deviceShim]);

const extraItems = Array.from({ length: 24 }, (_, index) => ({ type: "message", data: {
  id: `x${index}`, sequence: index + 3, role: index % 2 ? "agent" : "user", body: `Note ${index + 1}.`,
  created_at: new Date(Date.UTC(2026, 8, 24, 1, index + 3)).toISOString(),
} }));
const SURFACES = {
  chat: { root: "#rail-composer", scroller: "#rail-body", rows: "#rail-body .thread-message",
    mount: (page, basePath) => mountChatMenu(page, basePath, "draft line", { theme: "dark", extraItems }) },
  "task chat": { root: "[data-task-composer]", scroller: "[data-task-chat-scroll]", rows: ".task-chat-message",
    mount: (page, basePath) => mountTaskReply(page, basePath, { theme: "dark" }) },
};
const SIZES = [[390, 844], [1320, 850]];
const cases = Object.keys(SURFACES).flatMap((surface) => SIZES.map((size) => [surface, ...size]));
const DRAFT = "The start of a draft that keeps going until it has to wrap, however wide its composer is. ".repeat(4);

const readShape = (page, root) => page.evaluate((root) => {
  const input = [...document.querySelectorAll(`${root} textarea`)].find((node) => node.getClientRects().length);
  const box = input.closest(".composer");
  const [outer, field, send] = [box, input, box.querySelector(".composer-send")].map((node) => node.getBoundingClientRect());
  const style = getComputedStyle(input);
  const lineRoom = input.clientHeight - parseFloat(style.paddingTop);
  return {
    // Exactly one: a sliver more would show the top of the next line.
    oneLine: Math.abs(lineRoom - parseFloat(style.lineHeight)) < 1,
    expanded: box.classList.contains("is-expanded"), height: outer.height,
    field: field.height, spansBox: outer.width - field.width < 20, aboveControls: field.bottom <= send.top + 1,
    scrolled: input.scrollTop, caret: input.selectionStart,
  };
}, root);

async function withSurface(surface, [width, height], check) {
  const { root, scroller, rows, mount } = SURFACES[surface];
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(8000);
    await installClock(page);
    await mount(page, basePath);
    const field = page.locator(`${root} textarea:visible`).first();
    await check({
      page, field, scroller: page.locator(scroller),
      shape: () => readShape(page, root),
      write: async (text) => { await field.fill(text); await settled(page); },
      leave: () => field.evaluate((input) => input.blur()),
      lastRow: () => page.locator(rows).last().evaluate((row) => row.getBoundingClientRect().bottom),
      boxTop: () => page.locator(`${root} .composer`).evaluate((box) => box.getBoundingClientRect().top),
      fromEnd: () => page.locator(scroller).evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop),
    });
  }, { width, height, hasTouch: width <= 640 });
}

it.each(cases)("keeps one full line of a %s draft at %ipx, and gives the row back without one", async (surface, ...size) => {
  await withSurface(surface, size, async ({ page, field, shape, write, leave }) => {
    const row = await shape();
    expect(row).toMatchObject({ expanded: false, spansBox: false, aboveControls: false });

    await write(DRAFT);
    await field.evaluate((input) => input.setSelectionRange(200, 200));
    const open = await shape();
    expect(open).toMatchObject({ expanded: true, spansBox: true, aboveControls: true });

    await leave();
    await passCollapseDelay(page, COLLAPSE_DELAY_MS - 2_000);
    expect(await shape()).toEqual(open);
    await passCollapseDelay(page, 2_000);
    const line = await shape();
    expect(line).toMatchObject({ expanded: false, spansBox: true, aboveControls: true, oneLine: true, scrolled: 0 });
    expect(open.field).toBeGreaterThan(line.field + 10);
    expect(line.height).toBeLessThan(row.height + 45);

    await field.focus();
    await settled(page);
    expect(await shape()).toMatchObject({ expanded: true, height: open.height, field: open.field, caret: 200 });

    await write("  \n ");
    await leave();
    await passCollapseDelay(page);
    expect(await shape()).toMatchObject({ expanded: false, spansBox: false, height: row.height });
  });
}, 40_000);

it.each(cases)("keeps the %s reader's place at %ipx when the composer collapses by itself", async (surface, ...size) => {
  await withSurface(surface, size, async ({ page, scroller, write, leave, lastRow, boxTop, fromEnd }) => {
    await scroller.evaluate((node) => { node.scrollTop = node.scrollHeight; });
    await write(DRAFT);
    await leave();
    await passCollapseDelay(page);
    await expect.poll(fromEnd).toBeLessThanOrEqual(1);
    expect(await lastRow()).toBeLessThanOrEqual(await boxTop() + 1);

    // Away from the end, what is being read stays where it is.
    await write(DRAFT);
    await scroller.evaluate((node) => { node.scrollTop = 120; });
    await page.waitForTimeout(400);
    const stood = await lastRow();
    await leave();
    await passCollapseDelay(page);
    await page.waitForTimeout(100);
    expect(await lastRow()).toBeCloseTo(stood, 0);
  });
}, 40_000);

it("waits for a reader who is selecting text, and collapses once they are done", async () => {
  await withSurface("chat", SIZES[1], async ({ page, shape, write, leave }) => {
    await write(DRAFT);
    await leave();
    await page.evaluate(() => {
      const row = document.querySelector("#rail-body .thread-message");
      getSelection().selectAllChildren(row);
    });
    const selected = await page.evaluate(() => getSelection().toString());
    await passCollapseDelay(page);
    expect((await shape()).expanded).toBe(true);
    expect(await page.evaluate(() => getSelection().toString())).toBe(selected);
    await page.evaluate(() => getSelection().removeAllRanges());
    await passCollapseDelay(page, 1_000);
    expect((await shape()).expanded).toBe(false);
  });
}, 30_000);

it("opens a task page with a saved draft at one full line", async () => {
  await taskPage.withPage(async ({ page, basePath }) => {
    await mountTask(page, basePath, "A saved draft.\nIts second line.");
    await expect.poll(() => readShape(page, "[data-task-comment-bar]"))
      .toMatchObject({ expanded: false, spansBox: true, aboveControls: true, oneLine: true });
  }, { width: 390, height: 844 });
}, 30_000);
