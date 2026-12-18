// #557: real cached task comments keep their identity and reply action below
// the measured task page head, and release the header at the end of the card.
import { afterAll, beforeAll, expect, it } from "vitest";
import { captureLayout, openLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { LONG, SHORT, commentGeometry, markLongCommentMentioned, modes, mountCommentHeaderPage, parkComment, settleHeader, updateCommentTaskIdentity, updateCommentTaskTitle } from "./taskCommentHeaderFixture.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession({ plugins: [deviceShim] }); }, 30_000);
afterAll(async () => { await session?.close(); });

function expectReplyHeader(geometry) {
  expect(geometry.buttonInHeader, "reply belongs in the comment identity header").toBe(true);
  expect(geometry.icon, "reply is an SVG icon").toBe(true);
  expect(geometry.visibleText, "the icon has no visible Reply label").toBe("");
  expect(geometry.accessibleLabel).toBe("Reply");
  expect(geometry.card.right - geometry.button.right, "reply occupies the right edge of its card").toBeLessThanOrEqual(16);
  expect(geometry.button.left).toBeGreaterThanOrEqual(geometry.header.left);
  expect(geometry.actor.right, "actor identity leaves room for the reply icon").toBeLessThanOrEqual(geometry.button.left);
  expect(geometry.button.right).toBeLessThanOrEqual(geometry.viewport.width);
  expect(geometry.button.top).toBeGreaterThanOrEqual(geometry.header.top - 1);
  expect(geometry.button.bottom).toBeLessThanOrEqual(geometry.header.bottom + 1);
  expect(geometry.documentWidth, "comments must not widen the phone viewport").toBeLessThanOrEqual(geometry.viewport.width + 1);
  expect(geometry.paneScrollLeft, "the task pane must not scroll horizontally").toBe(0);
}

function expectPinned(geometry) {
  expectReplyHeader(geometry);
  expect(Math.abs(geometry.header.top - geometry.pageHead.bottom), "comment header pins below the measured task page head").toBeLessThanOrEqual(1);
  expect(geometry.button.top, "reply remains below the task page head").toBeGreaterThanOrEqual(geometry.pageHead.bottom - 1);
  expect(geometry.button.bottom, "reply remains in the viewport").toBeLessThanOrEqual(geometry.viewport.height);
}

async function expectTaskHeaderRow(page, collapsed) {
  const row = page.locator(".task-head-row");
  for (const control of [".task-page-state", ".rail-watch", "[data-task-more]"]) {
    expect(await row.locator(control).count()).toBe(1);
  }
  const issueNumber = collapsed ? ".task-head-compact [aria-current] .task-number" : "[data-task-head-marks] .task-number";
  expect(await row.locator(issueNumber).textContent()).toBe("#557");
  const state = await row.evaluate((node) => {
    const marks = node.querySelector("[data-task-head-marks]");
    const compact = node.querySelector(".task-head-compact");
    const title = node.querySelector(".task-head-short-title");
    const actions = node.querySelector(".task-meta-actions");
    const fullTitle = node.closest(".task-page-head").querySelector(".task-page-title");
    return {
      marksVisible: getComputedStyle(marks).opacity === "1",
      inlineTitleVisible: !compact.inert && getComputedStyle(compact).opacity === "1",
      titleMatches: title.textContent === fullTitle.textContent,
      actionsVisible: getComputedStyle(actions).opacity === "1" && actions.getBoundingClientRect().height > 0,
    };
  });
  expect(state).toEqual({
    marksVisible: !collapsed, inlineTitleVisible: collapsed, titleMatches: true, actionsVisible: true,
  });
}

async function expandTaskHeader(page) {
  const { width, height } = page.viewportSize();
  await page.mouse.move(width / 2, height / 2);
  await page.mouse.wheel(0, -32);
  await page.locator(".task-page-head:not([data-collapsed])").waitFor({ timeout: 3_000 });
  await settleHeader(page);
}

for (const mode of modes) {
  it(`keeps the ${mode.label} ${mode.theme} comment header and reply visible only within their comment`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await mountCommentHeaderPage(page, basePath, mode.theme);
      await expectTaskHeaderRow(page, false);
      expect(await page.locator("[data-review-reply]").count(), "only today's eligible comments have reply").toBe(2);
      expect(await page.locator('[data-comment-id="tc-sticky-before"] [data-review-reply]').count()).toBe(0);

      await parkComment(page, SHORT, -80);
      const shortBefore = await commentGeometry(page, SHORT);
      expectReplyHeader(shortBefore);
      expect(shortBefore.row.height, "a short comment keeps a compact card").toBeLessThan(180);
      const bodyOffset = shortBefore.body.top - shortBefore.row.top;
      const headerOffset = shortBefore.header.top - shortBefore.row.top;

      await parkComment(page, LONG, 500);
      const middle = await commentGeometry(page, LONG);
      expect(middle.pageHeadCollapsed).toBe(true);
      await expectTaskHeaderRow(page, true);
      expect(middle.row.top).toBeLessThan(middle.pageHead.bottom - 400);
      expectPinned(middle);
      await captureLayout(page, `task557-${mode.label}-${mode.theme}-middle.png`);
      await parkComment(page, LONG, 900);
      const later = await commentGeometry(page, LONG);
      expectPinned(later);
      expect(later.body.top - middle.body.top).toBeCloseTo(-400, 0);

      await parkComment(page, LONG, later.row.height - later.header.height / 2);
      const leaving = await commentGeometry(page, LONG);
      expect(leaving.header.top, "header starts leaving when its comment ends").toBeLessThan(leaving.pageHead.bottom - 5);
      expect(leaving.header.bottom, "header stays bounded by its comment").toBeLessThanOrEqual(leaving.row.bottom + 1);

      await parkComment(page, SHORT, -80);
      const shortAfter = await commentGeometry(page, SHORT);
      expect(shortAfter.row.height).toBeCloseTo(shortBefore.row.height, 0);
      expect(shortAfter.body.top - shortAfter.row.top).toBeCloseTo(bodyOffset, 0);
      expect(shortAfter.header.top - shortAfter.row.top).toBeCloseTo(headerOffset, 0);
      const gone = await commentGeometry(page, LONG);
      expect(gone.header.bottom, "the previous comment header leaves with its comment").toBeLessThanOrEqual(gone.row.bottom + 1);
      await captureLayout(page, `task557-${mode.label}-${mode.theme}-short.png`);

      await parkComment(page, SHORT, 100);
      const passed = await commentGeometry(page, LONG);
      expect(passed.header.bottom, "the long comment header is no longer visible").toBeLessThan(passed.pageHead.bottom);

      await parkComment(page, LONG, 900);
      await expandTaskHeader(page);
      await parkComment(page, LONG, 900);
      const initial = await commentGeometry(page, LONG);
      expect(initial.pageHeadCollapsed).toBe(false);
      expect(initial.pageHead.height).toBeGreaterThan(middle.pageHead.height);
      expectPinned(initial);
      await updateCommentTaskTitle(page, "Comment header measurement follows a wrapped cached task title. ".repeat(4));
      await parkComment(page, LONG, 900);
      const wrapped = await commentGeometry(page, LONG);
      expect(wrapped.pageHeadCollapsed).toBe(false);
      expect(wrapped.pageHead.height, "cached title changes the measured expanded task head height").toBeGreaterThan(initial.pageHead.height + 20);
      expectPinned(wrapped);
      await page.setViewportSize({ width: mode.width === 390 ? 1280 : 390, height: mode.height });
      await parkComment(page, LONG, 900);
      const resized = await commentGeometry(page, LONG);
      expect(resized.pageHeadCollapsed).toBe(false);
      expect(Math.abs(resized.pageHead.height - wrapped.pageHead.height), "viewport wrapping changes the task head height").toBeGreaterThan(20);
      expectPinned(resized);
      await updateCommentTaskIdentity(page, "Agent with a deliberately long display name ".repeat(8));
      await parkComment(page, LONG, 900);
      expectPinned(await commentGeometry(page, LONG));
      await markLongCommentMentioned(page);
      await parkComment(page, LONG, 900);
      const mentioned = await commentGeometry(page, LONG);
      expectPinned(mentioned);
      expect(mentioned.header.left, "sticky header preserves the entire mention accent border").toBeGreaterThanOrEqual(mentioned.card.left + mentioned.cardBorderLeft);
      expect(mentioned.author.left, "mentioned header identity lines up with the comment body").toBeCloseTo(mentioned.body.left, 1);
      expect(errors).toEqual([]);
      await page.evaluate(() => window.__stickyPage.dispose());
    }, mode);
  }, 60_000);
}
