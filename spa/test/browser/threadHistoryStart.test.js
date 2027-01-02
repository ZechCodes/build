// The top of a chat whose held window does not start at its first message
// (#368): removed by the history limit, or cut short with nothing to press.
// On a phone and on a desktop, over synthetic history.
import { afterAll, beforeAll, expect, it } from "vitest";
import { waitForAsync } from "./asyncPageWait.mjs";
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
const REMOVED = "Older messages were removed by the chat history limit.";
const NONE_STORED = "No earlier messages are stored.";

/** The record holds `held` (inclusive) and says nothing is above it. The
 *  bridge stores `stored` and reports `boundary` when it has one. Sequences in
 *  `folded` (inclusive) are task notices, which fold into one row. */
async function seedCutChat({ held, stored, boundary = null, recordBoundary = boundary, folded = [0, -1], failing = 0, olderItemsRemain = false }) {
  const { app: { App }, rail: { mountAgentRail }, cache: { writeCached }, conversation: { cacheDismissedPost }, events: { greetBridge }, feed: { startFeed } } = window.__layoutModules;
  const deviceId = "cut-device", entityId = "cut-run", projectId = "cut-project", agentId = "cut-agent";
  const notice = (sequence) => ({ role: "user", from_build: true, body: `Notice ${sequence}`,
    from_task: { task_id: `task-${sequence}`, number: sequence, title: `Fixture task ${sequence}` },
    task_notice: { actor: { kind: "agent", agent_id: "worker" }, action: "commented", comment_id: `tc-${sequence}` } });
  const itemsBetween = ([from, through]) => Array.from({ length: through - from + 1 }, (_, index) => from + index)
    .map((sequence) => ({ type: "message", data: { id: `m-${sequence}`, sequence,
      ...(sequence >= folded[0] && sequence <= folded[1] ? notice(sequence) : { role: "agent", body: `Reply ${sequence}` }) } }));
  const history = itemsBetween(stored);
  let last = stored[1];
  App.devices = [{ id: deviceId, name: "Fixture computer" }];
  App.selectedDeviceId = deviceId;
  await greetBridge(async () => ({ api_version: "3.24.0", capabilities: ["threads.leanActivity"], push_events: false }), { deviceId });
  await writeCached({ deviceId, entityId, kind: "row", sub: "" }, {
    kind: "project", entity_id: entityId, run_id: entityId, project_id: projectId,
    agents: [{ id: agentId, ordinal: 1, topic: "Cut history", provider: "claude_adk", state: "idle", working: false,
      unread_count: 0, read_through_sequence: last }],
  });
  await writeCached({ deviceId, entityId: "", kind: "projects", sub: "" }, [{ id: projectId, project_id: projectId, name: "Build fixture" }]);
  window.__threadTarget = { deviceId, entityId, kind: "thread", sub: agentId };
  await writeCached(window.__threadTarget, {
    items: itemsBetween(held), deliveredSequence: held[1], olderItemsRemain, knownTotalItems: null, activityDigests: [],
    ...(recordBoundary && { historyStartSequence: recordBoundary }),
  });
  await startFeed();
  window.__older = [];
  window.__dismissOlderMessage = async (sequence) => {
    const index = history.findIndex((row) => row.data.sequence === sequence);
    const item = { type: "message", data: { id: `m-${sequence}`, sequence, updated_sequence: ++last,
      role: "user", delivery_status: "dismissed" } };
    history[index] = item;
    return cacheDismissedPost(window.__threadTarget, item);
  };
  mountAgentRail(document.querySelector("#agent-rail"), {
    kind: "project", deviceId, entityId, projectId, openAgentId: agentId, hosted: true,
    call: async (method, params) => {
      if (method === "models.list") return { providers: [] };
      if (method !== "thread.page") return {};
      const { before_sequence: before = Infinity, after_sequence: after = 0, limit = 20 } = params;
      if (before !== Infinity) window.__older.push(before);
      if (before !== Infinity && window.__older.length <= failing) throw new Error("fixture read failed");
      const eligible = history.filter(({ data }) => data.sequence < before && data.sequence > after);
      const items = eligible.slice(-limit);
      return { items: items.filter(({ data }) => data.delivery_status !== "dismissed"),
        dismissed_items: items.filter(({ data }) => data.delivery_status === "dismissed"),
        thread_last_sequence: last, thread_total: history.length, oldest_sequence: items[0]?.data.sequence,
        has_more: eligible.length > items.length, activity_digests: [], ...(boundary && { history_start_sequence: boundary }) };
    },
  });
}

const pause = (page) => page.waitForTimeout(500);
const inCutChat = ({ size }, seed, check) => session.withPage(async ({ page, basePath }) => {
  await mountLayout(page, shellHtml(), { basePath, styles: SHELL_STYLES });
  await loadBrowserModules(page, {
    app: "src/app.js", rail: "src/core/agentRail.js", cache: "src/core/localCache.js",
    events: "src/core/changeEvents.js", feed: "src/core/taskFeed.js", conversation: "src/core/conversationCache.js", ...hostedLayoutModule,
  }, basePath);
  await page.evaluate(standHostedLayout);
  await page.evaluate(seedCutChat, seed);
  await page.waitForSelector("#rail-body .thread-items > [data-key]", { timeout: 8000 });
  await pause(page);
  await check(page);
}, size);

const toTop = async (page) => {
  await page.locator("#rail-body").evaluate((body) => { body.scrollTop = 0; });
  await pause(page);
};
const olderReads = (page) => page.evaluate(() => window.__older);
const checkButton = (page) => page.getByRole("button", { name: "Check for earlier messages" });
const showButton = (page) => page.getByRole("button", { name: "Show earlier messages" });
const note = (page) => page.locator("#rail-body .thread-history-note");
const topRow = (page) => page.locator("#rail-body .thread-items > [data-key]").first();

it.each(LAYOUTS)("explains a removed start on $layout and reads nothing", async (at) => {
  await inCutChat(at, { held: [401, 440], stored: [401, 440], boundary: 401 }, async (page) => {
    await toTop(page);
    await captureLayout(page, `history-removed-${at.layout}.png`);
    expect(await topRow(page).textContent()).toBe(REMOVED);
    const [row, body] = [await note(page).boundingBox(), await page.locator("#rail-body").boundingBox()];
    expect(row.y).toBeGreaterThanOrEqual(body.y);
    expect(row.x).toBeGreaterThanOrEqual(body.x);
    expect(row.x + row.width).toBeLessThanOrEqual(body.x + body.width);
    expect(await checkButton(page).count() + await showButton(page).count()).toBe(0);
    expect(await olderReads(page)).toEqual([]);
  });
}, 60_000);

it.each(LAYOUTS)("recovers stored messages above a silent cutoff on $layout, only when asked", async (at) => {
  await inCutChat(at, { held: [401, 440], stored: [1, 440] }, async (page) => {
    const draft = page.locator("#agent-rail textarea").first();
    await draft.fill("A draft in progress");
    await toTop(page);
    await captureLayout(page, `history-check-${at.layout}.png`);
    expect(await checkButton(page).isVisible()).toBe(true);
    expect(await note(page).count()).toBe(0);
    expect(await olderReads(page)).toEqual([]);

    await page.locator("#rail-body").evaluate((body) => { body.onscroll = null; });
    const anchor = page.locator('#rail-body .thread-items > [data-sequence="401"]');
    const before = (await anchor.boundingBox()).y;
    await checkButton(page).click();
    await page.waitForSelector('#rail-body .thread-items > [data-sequence="381"]', { state: "attached" });
    await pause(page);
    expect(Math.abs((await anchor.boundingBox()).y - before)).toBeLessThan(2);
    expect(await olderReads(page)).toEqual([401]);
    expect(await draft.inputValue()).toBe("A draft in progress");
    expect(await checkButton(page).count()).toBe(0);
    expect(await showButton(page).count()).toBe(1);
  });
}, 60_000);

it("keeps the phone reader anchored and pages every older message once after a late dismissal", async () => {
  await inCutChat(LAYOUTS[0], { held: [178, 227], stored: [1, 227], olderItemsRemain: true }, async (page) => {
    await page.locator("#rail-body").evaluate((body) => { body.onscroll = null; });
    await toTop(page);
    const anchor = page.locator('#rail-body .thread-items > [data-sequence="178"]');
    const before = (await anchor.boundingBox()).y;
    expect(await page.evaluate(() => window.__dismissOlderMessage(13))).toBe(true);
    await pause(page);
    expect(Math.abs((await anchor.boundingBox()).y - before)).toBeLessThan(2);

    const loadOlder = showButton(page);
    await loadOlder.click();
    await page.waitForFunction(() => window.__older.length === 1);
    expect(await olderReads(page)).toEqual([178]);
    await page.waitForSelector('#rail-body .thread-items > [data-sequence="158"]', { state: "attached" });
    expect(Math.abs((await anchor.boundingBox()).y - before)).toBeLessThan(2);

    let floor = 158;
    while (floor > 1) {
      await page.locator("#rail-body").evaluate((body) => {
        body.onscroll = null;
        body.scrollTop = 0;
      });
      await loadOlder.click({ timeout: 5000 });
      floor = Math.max(1, floor - 20);
      await waitForAsync(page, async (first) => {
        const { value } = await window.__layoutModules.cache.readCached(window.__threadTarget);
        return value.items[0]?.data.sequence === first;
      }, floor);
    }
    expect(await olderReads(page)).toEqual([178, 158, 138, 118, 98, 78, 58, 38, 18]);
    const rows = await page.evaluate(async () => {
      const { value } = await window.__layoutModules.cache.readCached(window.__threadTarget);
      return value.items.map(({ data }) => ({ sequence: data.sequence, status: data.delivery_status }));
    });
    expect(rows.map(({ sequence }) => sequence)).toEqual(Array.from({ length: 227 }, (_, index) => index + 1));
    expect(rows[12].status).toBe("dismissed");
  });
}, 75_000);

it.each(LAYOUTS)("says once on $layout that a check found nothing, without claiming removal", async (at) => {
  await inCutChat(at, { held: [401, 440], stored: [401, 440] }, async (page) => {
    await toTop(page);
    await checkButton(page).click();
    await note(page).waitFor();
    await captureLayout(page, `history-none-${at.layout}.png`);
    expect(await topRow(page).textContent()).toBe(NONE_STORED);
    await page.locator("#rail-body").evaluate((body) => { body.scrollTop = body.scrollHeight; });
    await toTop(page);
    expect(await checkButton(page).count()).toBe(0);
    expect(await olderReads(page)).toEqual([401]);
  });
}, 60_000);

it.each(LAYOUTS)("explains removal on $layout once a check learns of it", async (at) => {
  await inCutChat(at, { held: [401, 440], stored: [381, 440], boundary: 381, recordBoundary: null }, async (page) => {
    await toTop(page);
    await checkButton(page).click();
    await page.waitForSelector('#rail-body .thread-items > [data-sequence="381"]', { state: "attached" });
    await pause(page);
    expect(await topRow(page).textContent()).toBe(REMOVED);
    expect(await olderReads(page)).toEqual([401]);
  });
}, 60_000);

it.each(LAYOUTS)("keeps the check on $layout after a failed read", async (at) => {
  await inCutChat(at, { held: [401, 440], stored: [1, 440], failing: 1 }, async (page) => {
    await toTop(page);
    await checkButton(page).click();
    await pause(page);
    expect(await olderReads(page)).toEqual([401]);
    expect(await checkButton(page).count()).toBe(1);
    await checkButton(page).click();
    await page.waitForSelector('#rail-body .thread-items > [data-sequence="381"]', { state: "attached" });
  });
}, 60_000);

it.each(LAYOUTS)("bounds a check on $layout that only finds folded rows", async (at) => {
  await inCutChat(at, { held: [401, 440], stored: [1, 440], folded: [50, 402] }, async (page) => {
    await page.locator("#rail-body").evaluate((body) => { body.onscroll = null; });
    await toTop(page);
    await checkButton(page).click();
    await page.waitForFunction(() => window.__older.length >= 10);
    await pause(page);
    expect(await olderReads(page)).toHaveLength(10);
    expect(await showButton(page).count()).toBe(1);
  });
}, 60_000);

it.each(LAYOUTS)("leaves an ordinary chat on $layout uncluttered", async (at) => {
  await inCutChat(at, { held: [1, 30], stored: [1, 30] }, async (page) => {
    await toTop(page);
    expect(await note(page).count() + await checkButton(page).count() + await showButton(page).count()).toBe(0);
    expect(await olderReads(page)).toEqual([]);
  });
}, 60_000);
