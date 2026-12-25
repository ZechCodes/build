// The markers at a chat's right edge: one for every message the user sent,
// loaded or not (#462). On a phone and on a desktop, over synthetic history.
import { writeFile } from "node:fs/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import { captureLayout, openLayoutSession } from "./layoutHarness.mjs";
import { LAYOUTS, mountLongChat, readsIn as reads } from "./longChatSeed.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession(); });
afterAll(async () => { await session?.close(); });

/** Runs in the page. */
function countMarkers() {
  // Every count the column shows once the conversation is drawn, so one that
  // crept up, or fell back to nothing, is seen.
  window.__counts = [];
  const count = () => {
    const source = document.querySelector("#rail-body .thread-user-nav-source");
    const ticks = source?.content.childElementCount;
    if (ticks !== undefined && ticks !== (window.__counts.at(-1) ?? 0)) window.__counts.push(ticks);
    requestAnimationFrame(count);
  };
  count();
}

const inLongChat = ({ size }, seed, check) => session.withPage(async ({ page, basePath }) => {
  await mountLongChat(page, basePath, seed, { before: () => page.evaluate(countMarkers) });
  await check(page);
}, size);

const counts = (page) => page.evaluate(() => window.__counts);
const waitForTicks = (page, count) => page.waitForFunction((wanted) =>
  document.querySelector("#rail-body .thread-user-nav-source")?.content.childElementCount === wanted, count, { timeout: 8000 });
const active = (page) => page.evaluate(() => document.querySelector("#rail-body .thread-user-tick.active")?.dataset.key);
/** Bring the oldest marker into the column's own window, as scrolling does,
 *  without loading anything: the list is what the column pages through. */
const pressMarker = (page, key) => page.evaluate((wanted) => {
  const list = document.querySelector("#rail-body .thread-user-nav-list");
  const drawn = list.querySelector(`[data-key="${wanted}"]`);
  if (drawn) return drawn.click();
  const source = document.querySelector("#rail-body .thread-user-nav-source").content.querySelector(`[data-key="${wanted}"]`);
  const tick = list.appendChild(source.cloneNode(true));
  tick.click();
  tick.remove();
}, key);
const landedOn = (page, sequence) => page.waitForFunction((wanted) => {
  const body = document.querySelector("#rail-body");
  const row = body.querySelector(`.thread-items > .thread-message.user[data-sequence="${wanted}"]`);
  if (!row) return false;
  const top = row.getBoundingClientRect().top - body.getBoundingClientRect().top;
  return top >= -2 && top < 160;
}, sequence, { timeout: 15_000 });

it.each(LAYOUTS)("shows every marker on $layout before any history is loaded, and no more while scrolling up", async (at) => {
  await inLongChat(at, { total: 401, every: 20 }, async (page) => {
    await waitForTicks(page, 21);
    expect(await reads(page, "thread.page")).toEqual([]);
    expect(await reads(page, "thread.user_messages")).toHaveLength(1);
    const column = await page.locator("#rail-body .thread-user-nav-list").boundingBox();
    const body = await page.locator("#rail-body").boundingBox();
    expect(await page.locator("#rail-body .thread-user-tick").count()).toBe(12);
    expect(column.x + column.width).toBeLessThanOrEqual(body.x + body.width);
    expect(column.y).toBeGreaterThanOrEqual(body.y);
    await captureLayout(page, `user-marks-${at.layout}.png`);
    const settled = (await counts(page)).length;
    for (let pass = 0; pass < 6; pass += 1) {
      await page.locator("#rail-body").evaluate((element) => { element.scrollTop = 0; });
      await page.waitForTimeout(250);
    }
    expect((await reads(page, "thread.page")).length).toBeGreaterThan(1);
    const shown = await counts(page);
    expect(shown.slice(settled - 1)).toEqual([21]);
    expect(await reads(page, "thread.user_messages")).toHaveLength(1);
  });
}, 60_000);

it.each(LAYOUTS)("goes to the oldest message on $layout in one move", async (at) => {
  await inLongChat(at, { total: 1001, every: 20, slow: 120 }, async (page) => {
    await waitForTicks(page, 51);
    await page.evaluate(() => {
      const body = document.querySelector("#rail-body");
      window.__tops = new Set();
      const follow = () => { window.__tops.add(body.querySelector(".thread-items > [data-sequence]")?.dataset.sequence); requestAnimationFrame(follow); };
      follow();
    });
    await pressMarker(page, "1");
    await landedOn(page, 1);
    await captureLayout(page, `user-marks-oldest-${at.layout}.png`);
    const older = await reads(page, "thread.page");
    expect(older.map(({ limit }) => limit)).toEqual(older.map(() => 200));
    expect(older).toHaveLength(5);
    // The rows drawn at the top went straight from the newest page's to the
    // first message: no page in between was shown.
    expect(await page.evaluate(() => window.__tops.size)).toBeLessThanOrEqual(2);
    expect(await active(page)).toBe("1");
    expect(await page.locator('#rail-body [aria-busy="true"]').count()).toBe(0);
    expect((await counts(page)).at(-1)).toBe(51);
  });
}, 60_000);

it.each(LAYOUTS)("shows a marker loading on $layout, says when it failed, and tries again", async (at) => {
  await inLongChat(at, { total: 401, every: 20, slow: 900, failing: 1 }, async (page) => {
    await waitForTicks(page, 21);
    const tick = page.locator('#rail-body .thread-user-tick[data-key="201"]');
    await tick.click();
    await page.waitForSelector('#rail-body .thread-user-tick[data-key="201"][aria-busy="true"]');
    await page.waitForTimeout(300); // the marker has widened
    await captureLayout(page, `user-marks-loading-${at.layout}.png`);
    await page.getByText("Could not load that message").first().waitFor();
    await captureLayout(page, `user-marks-failed-${at.layout}.png`);
    expect(await page.locator('#rail-body [aria-busy="true"]').count()).toBe(0);
    await tick.click();
    await landedOn(page, 201);
    expect(await active(page)).toBe("201");
  });
}, 60_000);

it("lists only what the history limit kept", async () => {
  await inLongChat(LAYOUTS[0], { total: 401, every: 20, start: 200 }, async (page) => {
    await waitForTicks(page, 11);
    await pressMarker(page, "201");
    await landedOn(page, 201);
  });
}, 60_000);

it("adds a new message's marker without reading the list again", async () => {
  await inLongChat(LAYOUTS[1], { total: 401, every: 20 }, async (page) => {
    await waitForTicks(page, 21);
    await page.evaluate(() => window.__append({ type: "message", data: { id: "m-402", sequence: 402, role: "user", body: "One more" } }));
    await waitForTicks(page, 22);
    expect(await reads(page, "thread.user_messages")).toHaveLength(1);
  });
}, 60_000);

it("draws the loaded messages' markers alone on a bridge that cannot list them", async () => {
  await inLongChat(LAYOUTS[1], { total: 401, every: 20, capable: false }, async (page) => {
    await waitForTicks(page, 1);
    await page.waitForTimeout(400);
    expect(await reads(page, "thread.user_messages")).toEqual([]);
    expect(await counts(page)).toEqual([1]);
  });
}, 60_000);

it("starts the markers over when the conversation is reset", async () => {
  await inLongChat(LAYOUTS[1], { total: 401, every: 20 }, async (page) => {
    await waitForTicks(page, 21);
    await page.evaluate(() => window.__reset(61));
    await waitForTicks(page, 4);
    const keys = await page.evaluate(() => [...document.querySelector("#rail-body .thread-user-nav-source").content.children].map(({ dataset }) => dataset.key));
    expect(keys).toEqual(["1", "21", "41", "61"]);
    await pressMarker(page, "1");
    await landedOn(page, 1);
  });
}, 60_000);

// BUILD_MARK_TIMINGS=<file> writes there how long a very long conversation takes.
it.skipIf(!process.env.BUILD_MARK_TIMINGS)("times the markers of a 20,000-message conversation", async () => {
  await inLongChat(LAYOUTS[1], { total: 20_001, every: 10 }, async (page) => {
    const started = Date.now();
    await waitForTicks(page, 2001);
    const listed = Date.now() - started;
    const from = Date.now();
    await pressMarker(page, "1");
    await page.waitForFunction(() => document.querySelector('#rail-body .thread-message.user[data-sequence="1"]'), null, { timeout: 120_000 });
    const jump = Date.now() - from;
    const pages = await reads(page, "thread.page");
    await writeFile(process.env.BUILD_MARK_TIMINGS, JSON.stringify({ messages: 20_001, marks: 2001, marksAfterFirstPaintMs: listed, jumpToOldestMs: jump,
      lastPageAskedMs: pages.at(-1).at - from, pagesRead: pages.length, listReads: (await reads(page, "thread.user_messages")).length }));
  });
}, 200_000);
