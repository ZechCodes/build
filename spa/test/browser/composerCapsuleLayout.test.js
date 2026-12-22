// The collapsed composer's own height, and what it and the activity pill leave
// uncovered of the conversation (#261), on the production chat and task page.
import { expect, it } from "vitest";
import { chatMenuModuleGroups, mountChatMenu, settled } from "./chatMenuSeed.mjs";
import { captureLayout, useLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { mountVerdictReviewTask } from "./taskReviewVerdictsFixture.mjs";

const chat = await useLayoutSession(chatMenuModuleGroups.map(Object.values));
const review = await useLayoutSession([deviceShim]);

const CAPSULE = { least: 48, most: 52 };
const PHONES = [[320, 640], [360, 740], [390, 844], [430, 932]];

function expectCapsule(height) {
  expect(height).toBeGreaterThanOrEqual(CAPSULE.least);
  expect(height).toBeLessThanOrEqual(CAPSULE.most);
}

const minute = (at) => new Date(Date.UTC(2026, 8, 24, 1, at)).toISOString();
const extraItems = Array.from({ length: 24 }, (_, index) => ({ type: "message", data: {
  id: `x${index}`, sequence: index + 3, role: index % 2 ? "agent" : "user", created_at: minute(index + 3),
  body: `Note ${index + 1}. Every line of it stays readable.`,
} }));

/** Bring the first or last row to its end of `scroller`, and read the boxes there once it has settled. */
async function readAtEnd(page, end, { scroller, rows, above, below, capsule }) {
  await page.locator(scroller).evaluate((element, { end, rows }) => {
    if (end === "last") { element.scrollTop = element.scrollHeight; return; }
    element.scrollTop = 0;
    [...element.querySelectorAll(rows)].find((row) => row.getClientRects().length).scrollIntoView({ block: "start" });
  }, { end, rows });
  await settled(page);
  return page.evaluate(({ end, rows, above, below, capsule }) => {
    const box = (element) => { const { top, bottom, height } = element.getBoundingClientRect(); return { top, bottom, height }; };
    const shown = [...document.querySelectorAll(rows)].filter((row) => row.getClientRects().length);
    return {
      row: box(end === "first" ? shown[0] : shown.at(-1)),
      above: box(document.querySelector(above)), below: box(document.querySelector(below)), capsule: box(document.querySelector(capsule)),
    };
  }, { end, rows, above, below, capsule });
}

const CHAT = { scroller: "#rail-body", rows: "#rail-body .thread-message", above: "#rail-activity .floating-panels-bar", below: "#rail-composer .composer", capsule: "#rail-composer .composer" };

it.each([...PHONES, [1320, 850]])("keeps the chat's first and last messages clear of the pill and the composer at %ipx", async (width, height) => {
  await chat.withPage(async ({ page, basePath }) => {
    await mountChatMenu(page, basePath, String(width), { theme: "dark", extraItems });
    await page.locator(CHAT.above).first().waitFor();
    const first = await readAtEnd(page, "first", CHAT);
    expect(first.row.top).toBeGreaterThanOrEqual(first.above.bottom);
    await captureLayout(page, `composer-capsule-chat-first-${width}.png`);
    const last = await readAtEnd(page, "last", CHAT);
    expect(last.row.bottom).toBeLessThanOrEqual(last.below.top);
    expectCapsule(last.capsule.height);
    await captureLayout(page, `composer-capsule-chat-last-${width}.png`);
  }, { width, height, hasTouch: width <= 640 });
}, 60_000);

const TASK = { scroller: "#task-pane", rows: "#task-pane .task-comment:not(.task-comment-bar)", above: ".task-page-head", below: "[data-task-comment-bar]", capsule: "[data-task-comment-bar] .composer" };

it.each(PHONES)("keeps the review's first and last comments clear of the head and the verdict bar at %ipx", async (width, height) => {
  await review.withPage(async ({ page, basePath }) => {
    await mountVerdictReviewTask(page, basePath);
    await page.locator('button[data-review-view="comments"]').click();
    const first = await readAtEnd(page, "first", TASK);
    expect(first.row.top).toBeGreaterThanOrEqual(first.above.bottom);
    await captureLayout(page, `composer-capsule-review-first-${width}.png`);
    const last = await readAtEnd(page, "last", TASK);
    expect(last.row.bottom).toBeLessThanOrEqual(last.below.top);
    expectCapsule(last.capsule.height);
    // The verdict row (21px), the capsule (50px) and 4px under it.
    expect(last.below.height).toBeLessThanOrEqual(76);
    await captureLayout(page, `composer-capsule-review-last-${width}.png`);
  }, { width, height, hasTouch: width <= 640 });
}, 60_000);
