// The markers at a chat's right edge: one for every message the user sent,
// loaded or not (#462). On a phone and on a desktop, over synthetic history.
import { writeFile } from "node:fs/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";
import { shellHtml, SHELL_STYLES } from "./chatMenuSeed.mjs";
import { hostedLayoutModule, standHostedLayout } from "./hostedChatShell.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession(); });
afterAll(async () => { await session?.close(); });

const LAYOUTS = [
  { layout: "phone", size: { width: 390, height: 844 } },
  { layout: "desktop", size: { width: 1440, height: 900 } },
];

/** A conversation of `total` messages the user spoke in every `every`th of,
 *  with agents' and Build's messages between, and only the newest 20 held. */
async function seedLongChat({ total, every, start = 1, capable = true, failing = 0, slow = 0 }) {
  const { app: { App }, rail: { mountAgentRail }, cache: { writeCached, mergeCachedAtomically }, events: { greetBridge }, feed: { startFeed } } = window.__layoutModules;
  const deviceId = "mark-device", entityId = "mark-run", projectId = "mark-project", agentId = "mark-agent";
  const at = (sequence) => new Date(Date.UTC(2026, 0, 1) + sequence * 60_000).toISOString();
  const words = (sequence) => {
    if (sequence % every === 1) return { role: "user", body: `Question ${sequence}` };
    if (sequence % 7 === 0) return { role: "user", from_agent: { id: "a-2" }, body: `Report ${sequence}` };
    if (sequence % 11 === 0) return { role: "user", from_build: true, body: `Notice ${sequence}` };
    return { role: "agent", body: `Reply ${sequence}. ${"Some detail about the work. ".repeat(4)}` };
  };
  const spoken = (last) => Array.from({ length: last - start + 1 }, (_, index) => start + index)
    .map((sequence) => ({ type: "message", data: { id: `m-${sequence}`, sequence, created_at: at(sequence), ...words(sequence) } }));
  let threadId = null, history = spoken(total);
  App.devices = [{ id: deviceId, name: "Fixture computer" }];
  App.selectedDeviceId = deviceId;
  await greetBridge(async () => ({ api_version: capable ? "3.70.0" : "3.69.0",
    capabilities: ["threads.leanActivity", ...(capable ? ["thread.user_messages"] : [])], push_events: false }), { deviceId });
  const writeRow = () => writeCached({ deviceId, entityId, kind: "row", sub: "" }, {
    kind: "project", entity_id: entityId, run_id: entityId, project_id: projectId,
    agents: [{ id: agentId, ordinal: 1, topic: "Long history", provider: "claude_adk", state: "idle", working: false,
      unread_count: 0, read_through_sequence: total, ...(threadId && { thread_id: threadId }) }],
  });
  await writeRow();
  await writeCached({ deviceId, entityId: "", kind: "projects", sub: "" }, [{ id: projectId, project_id: projectId, name: "Build fixture" }]);
  await writeCached({ deviceId, entityId, kind: "thread", sub: agentId }, {
    items: history.slice(-20), deliveredSequence: total, olderItemsRemain: total - start >= 20, knownTotalItems: null, activityDigests: [],
    ...(start > 1 && { historyStartSequence: start }),
  });
  await startFeed();
  window.__reads = [];
  window.__failing = failing;
  window.__append = (item) => mergeCachedAtomically({ deviceId, entityId, kind: "thread", sub: agentId },
    (held) => ({ ...held, items: [...held.items, item], deliveredSequence: item.data.sequence }));
  // A reset: the same chat, now another conversation of `last` messages.
  window.__reset = async (last) => {
    threadId = "thread-after-reset";
    total = last;
    history = spoken(last);
    await writeCached({ deviceId, entityId, kind: "thread", sub: agentId }, {
      items: history.slice(-20), thread_id: threadId, deliveredSequence: last, olderItemsRemain: last > 20, knownTotalItems: null, activityDigests: [],
    });
    await writeRow();
  };
  mountAgentRail(document.querySelector("#agent-rail"), {
    kind: "project", deviceId, entityId, projectId, openAgentId: agentId, hosted: true,
    call: async (method, params) => {
      if (method === "models.list") return { providers: [] };
      if (method === "thread.user_messages") {
        window.__reads.push({ method, after: params.after_sequence });
        const all = history.filter(({ data }) => data.sequence % every === 1 && data.sequence > params.after_sequence);
        const page = all.slice(0, params.limit), more = all.length > page.length;
        return { thread_id: threadId, messages: page.map(({ data: { id, sequence, created_at } }) => ({ id, sequence, created_at })),
          through_sequence: more ? page.at(-1).data.sequence : total, has_more: more, history_start_sequence: start > 1 ? start : 0 };
      }
      if (method !== "thread.page") return {};
      const { before_sequence: before = Infinity, after_sequence: after = 0, limit = 20 } = params;
      if (before !== Infinity) {
        window.__reads.push({ method, before, limit, at: Date.now() });
        if (slow) await new Promise((resolve) => setTimeout(resolve, slow));
        if (window.__failing-- > 0) throw new Error("fixture read failed");
      }
      const eligible = history.filter(({ data }) => data.sequence < before && data.sequence > after);
      const items = eligible.slice(-limit);
      return { ...(threadId && { thread_id: threadId }), items, thread_last_sequence: total, thread_total: history.length, oldest_sequence: items[0]?.data.sequence,
        has_more: eligible.length > items.length, activity_digests: [], ...(start > 1 && { history_start_sequence: start }) };
    },
  });
}

const inLongChat = ({ size }, seed, check) => session.withPage(async ({ page, basePath }) => {
  await mountLayout(page, shellHtml(), { basePath, styles: SHELL_STYLES });
  await loadBrowserModules(page, {
    app: "src/app.js", rail: "src/core/agentRail.js", cache: "src/core/localCache.js",
    events: "src/core/changeEvents.js", feed: "src/core/taskFeed.js", ...hostedLayoutModule,
  }, basePath);
  await page.evaluate(standHostedLayout);
  await page.evaluate(() => {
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
  });
  await page.evaluate(seedLongChat, seed);
  await page.waitForSelector("#rail-body .thread-items > [data-key]", { timeout: 8000 });
  await check(page);
}, size);

const counts = (page) => page.evaluate(() => window.__counts);
const reads = (page, method) => page.evaluate((wanted) => window.__reads.filter((read) => read.method === wanted), method);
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
