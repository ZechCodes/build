// A page of older history that draws no row of its own (#327): the bridge
// pages by messages, and task notices fold into one run of past actions. Both
// ways of asking, on a phone and on a desktop, over synthetic history.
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
const COLD_PAGE = 23;
const OLDER_PAGE = 20;

/** `runs` is the conversation oldest first, as [kind, how many]: "notice"
 *  folds, "said" is a row each. `failing` and `stalled` name older reads, from
 *  1, that throw or answer an empty page that still claims more, and `held`
 *  the ones that wait for `window.__release()`. `unread` is how many of the
 *  newest the reader has not seen. `beside` is a second agent's conversation. */
async function seedConversation({ runs, beside = null, failing = [], stalled = [], held = [], unread = 0, overnight = false }) {
  const { app: { App }, rail: { mountAgentRail }, cache: { writeCached }, events: { greetBridge }, feed: { startFeed }, merge: { stampWorkspace } } = window.__layoutModules;
  const deviceId = "folded-device", entityId = "folded-run", projectId = "folded-project", agentId = "folded-agent";
  const make = {
    said: (sequence) => ({ sequence, role: "agent", body: `Reply ${sequence}` }),
    notice: (sequence) => ({ sequence, role: "user", from_build: true, body: `Notice ${sequence}`,
      from_task: { task_id: `task-${sequence}`, number: sequence, title: `Fixture task ${sequence}` },
      task_notice: { actor: { kind: "agent", agent_id: "worker" }, action: "commented", comment_id: `tc-${sequence}` } }),
  };
  const historyOf = (told) => told.flatMap(([kind, count]) => Array(count).fill(kind))
    .map((kind, index) => ({ type: "message", data: { id: `m-${index + 1}`, ...make[kind](index + 1) } }));
  const histories = { [agentId]: historyOf(runs), ...(beside && { "beside-agent": historyOf(beside) }) };
  if (overnight) histories[agentId].at(-1).data.created_at = "2026-08-22T12:00:00Z";
  const agents = Object.entries(histories).map(([id, history], index) => ({ id, ordinal: index + 1, topic: `Folded history ${index + 1}`,
    provider: "claude_adk", state: "idle", working: false,
    unread_count: id === agentId ? unread : 0, read_through_sequence: history.length - (id === agentId ? unread : 0) }));
  const released = new Promise((resolve) => { window.__release = resolve; });
  App.devices = [{ id: deviceId, name: "Fixture computer" }];
  App.selectedDeviceId = deviceId;
  await greetBridge(async () => ({ api_version: "3.24.0", capabilities: ["threads.leanActivity"], push_events: false }), { deviceId });
  await writeCached({ deviceId, entityId, kind: "row", sub: "" }, {
    kind: "workspace", entity_id: entityId, run_id: entityId, project_id: projectId, workspace_id: "folded-workspace",
    agents,
  });
  await writeCached({ deviceId, entityId: "", kind: "projects", sub: "" }, [{ id: projectId, project_id: projectId, name: "Build fixture" }]);
  await writeCached({ deviceId, entityId: "", kind: "workspaces", sub: "" }, [
    stampWorkspace({ id: "folded-workspace", project_id: projectId, entity_id: entityId, name: "folded-history" }, deviceId),
  ]);
  await startFeed();
  window.__pages = [];
  mountAgentRail(document.querySelector("#agent-rail"), {
    kind: "workspace", deviceId, entityId, projectId, workspaceId: "folded-workspace", openAgentId: agentId, hosted: true,
    call: async (method, params) => {
      if (method === "models.list") return { providers: [] };
      if (method !== "thread.page") return {};
      const agent = params.agent_id || agentId;
      const history = histories[agent];
      const asked = { agent, after: params.after_sequence ?? null, before: params.before_sequence ?? null, items: 0 };
      window.__pages.push(asked);
      const older = window.__pages.filter((page) => page.agent === agent && page.before !== null).length;
      if (asked.before !== null && agent === agentId && held.includes(older)) await released;
      if (asked.before !== null && agent === agentId && failing.includes(older)) throw new Error("fixture read failed");
      const eligible = history.filter(({ data }) => (asked.before === null || data.sequence < asked.before)
        && (asked.after === null || data.sequence > asked.after));
      const limit = params.limit ?? 20;
      const batch = asked.after !== null && !params.newest ? eligible.slice(0, limit) : eligible.slice(-limit);
      const items = asked.before !== null && agent === agentId && stalled.includes(older) ? [] : batch;
      asked.items = items.length;
      return { items, thread_last_sequence: history.length, thread_total: history.length,
        oldest_sequence: items[0]?.data.sequence, has_more: eligible.length > items.length, activity_digests: [] };
    },
  });
}

/** What the reader sees: the rows but the button, and where they stand. */
const readTimeline = (agent = "folded-agent") => {
  const body = document.querySelector("#rail-body");
  const rows = [...body.querySelectorAll(".thread-items > [data-key]")].filter((row) => !row.matches(".thread-earlier"));
  const pages = window.__pages.filter((page) => page.agent === agent);
  return {
    pages: pages.length,
    messagesRead: pages.reduce((total, page) => total + page.items, 0),
    rows: rows.length,
    replies: body.querySelectorAll(".thread-items > .thread-message").length,
    fills: body.scrollHeight > body.clientHeight,
    offersEarlier: !!body.querySelector(".thread-earlier"),
  };
};

/** Resolves once no page has been asked for in a while. */
const settled = (page) => page.evaluate(async () => {
  let asked = -1;
  while (asked !== window.__pages.length) {
    asked = window.__pages.length;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
});

const inConversation = (size, seed, check) => session.withPage(async ({ page, basePath }) => {
  await mountLayout(page, shellHtml(), { basePath, styles: SHELL_STYLES });
  await loadBrowserModules(page, {
    app: "src/app.js", rail: "src/core/agentRail.js", cache: "src/core/localCache.js",
    events: "src/core/changeEvents.js", feed: "src/core/taskFeed.js", merge: "src/core/feedMerge.js", ...hostedLayoutModule,
  }, basePath);
  await page.evaluate(standHostedLayout);
  await page.evaluate(seedConversation, seed);
  await page.waitForSelector("#rail-body .thread-items > [data-key]", { timeout: 8000 });
  await settled(page);
  await check(page);
}, size);

const press = async (page) => {
  await page.locator("#rail-body .thread-earlier").click();
  await settled(page);
};

it.each(LAYOUTS)("fills a $layout panel whose newest page folds into one row", async ({ layout, size }) => {
  await inConversation(size, { runs: [["said", 60], ["notice", 60], ["said", 1]] }, async (page) => {
    const opened = await page.evaluate(readTimeline);
    await captureLayout(page, `folded-opening-${layout}.png`);
    // One page was a folded run and a reply; the fourth reaches the dialogue above.
    expect(opened).toEqual({ pages: 4, messagesRead: 83, rows: 24, replies: 23, fills: true, offersEarlier: true });
    expect(await page.locator("#rail-body").evaluate((body) => body.scrollHeight - body.clientHeight - body.scrollTop)).toBeLessThan(2);
  });
}, 60_000);

it.each(LAYOUTS)("a press on $layout reads past pages that only raise a folded count", async ({ layout, size }) => {
  await inConversation(size, { runs: [["said", 30], ["notice", 70], ["said", COLD_PAGE - 1]] }, async (page) => {
    // The newest page fills the panel by itself, so only the press reads.
    const before = await page.evaluate(readTimeline);
    expect(before).toEqual({ pages: 1, messagesRead: 23, rows: 23, replies: 22, fills: true, offersEarlier: true });
    const anchor = page.locator('#rail-body .thread-items > [data-sequence="101"]');
    await page.locator("#rail-body").evaluate((body) => { body.onscroll = null; body.scrollTop = 0; });
    const top = (await anchor.boundingBox()).y;
    await press(page);
    const after = await page.evaluate(readTimeline);
    await captureLayout(page, `folded-press-${layout}.png`);
    expect(after).toEqual({ pages: 5, messagesRead: 103, rows: 34, replies: 33, fills: true, offersEarlier: true });
    expect(Math.abs((await anchor.boundingBox()).y - top)).toBeLessThan(2);
  });
}, 60_000);

it.each(LAYOUTS)("opens ordinary history on $layout with one read", async ({ size }) => {
  await inConversation(size, { runs: [["said", 200]] }, async (page) => {
    expect(await page.evaluate(readTimeline)).toMatchObject({ pages: 1, fills: true, offersEarlier: true });
  });
}, 60_000);

it.each(LAYOUTS)("stops at the start of a $layout conversation that never fills", async ({ size }) => {
  await inConversation(size, { runs: [["notice", 50]] }, async (page) => {
    expect(await page.evaluate(readTimeline)).toMatchObject({ pages: 3, messagesRead: 50, rows: 1, offersEarlier: false });
  });
}, 60_000);

it.each(LAYOUTS)("caps the pages one $layout ask reads, and a press carries on", async ({ size }) => {
  await inConversation(size, { runs: [["said", 40], ["notice", 300]] }, async (page) => {
    const opened = await page.evaluate(readTimeline);
    expect(opened).toMatchObject({ pages: 11, messagesRead: COLD_PAGE + 10 * OLDER_PAGE, replies: 0, offersEarlier: true });
    await press(page);
    expect((await page.evaluate(readTimeline)).replies).toBeGreaterThan(0);
  });
}, 60_000);

it.each([
  { how: "a failed read", seed: { failing: [1] } },
  { how: "a cursor that stands still", seed: { stalled: [1] } },
].flatMap((stop) => LAYOUTS.map((at) => ({ ...stop, ...at }))))("stops on $how on $layout, and a press tries again", async ({ size, seed }) => {
  await inConversation(size, { runs: [["said", 30], ["notice", 40]], ...seed }, async (page) => {
    expect(await page.evaluate(readTimeline)).toMatchObject({ pages: 2, replies: 0, offersEarlier: true });
    await press(page);
    expect((await page.evaluate(readTimeline)).replies).toBeGreaterThan(0);
  });
}, 60_000);

/** Leave a read of the first conversation in flight and go to the second. */
const switchDuringRead = async (page) => {
  await page.locator("#rail-body .thread-earlier").click();
  await page.waitForFunction(() => window.__pages.some(({ before }) => before !== null));
  // The hosted panel keeps the strip out of sight, so its bubble is pressed in script.
  await page.evaluate(() => document.querySelector('[data-bubble="agent"][data-agent="beside-agent"]').click());
  await page.waitForFunction(() => window.__pages.some(({ agent }) => agent === "beside-agent")
    && document.querySelector("#rail-body .thread-items > [data-key]"));
  await settled(page);
};
const release = async (page) => {
  await page.evaluate(() => window.__release());
  await settled(page);
};
const fromEnd = (page) => page.locator("#rail-body").evaluate((body) => body.scrollHeight - body.clientHeight - body.scrollTop);
const PRESSED = { runs: [["said", 30], ["notice", 70], ["said", COLD_PAGE - 1]], held: [1] };

it.each(LAYOUTS)("a read left in flight on $layout does not cost the next conversation its fill", async ({ layout, size }) => {
  await inConversation(size, { ...PRESSED, beside: [["said", 60], ["notice", 60], ["said", 1]] }, async (page) => {
    await switchDuringRead(page);
    expect(await page.evaluate(readTimeline, "beside-agent")).toMatchObject({ pages: 1, replies: 1, fills: false });
    await release(page);
    await captureLayout(page, `folded-switch-${layout}.png`);
    expect(await page.evaluate(readTimeline, "beside-agent"))
      .toEqual({ pages: 4, messagesRead: 83, rows: 24, replies: 23, fills: true, offersEarlier: true });
    expect(await fromEnd(page)).toBeLessThan(2);
    // The walk left behind read the page it had asked for and no more.
    expect((await page.evaluate(readTimeline)).pages).toBe(2);
  });
}, 60_000);

it.each(LAYOUTS)("a late page on $layout leaves the next conversation where it was being read", async ({ size }) => {
  await inConversation(size, { ...PRESSED, beside: [["said", 200]] }, async (page) => {
    await switchDuringRead(page);
    const anchor = page.locator('#rail-body .thread-items > [data-sequence="190"]');
    await page.locator("#rail-body").evaluate((body) => { body.scrollTop = Math.round((body.scrollHeight - body.clientHeight) / 2); });
    const place = async () => ({ top: await page.locator("#rail-body").evaluate((body) => body.scrollTop), y: (await anchor.boundingBox()).y });
    await settled(page);
    const before = await place();
    expect(before.top).toBeGreaterThan(0);
    await release(page);
    expect(await place()).toEqual(before);
    expect(await page.evaluate(readTimeline, "beside-agent")).toMatchObject({ pages: 1, replies: 23 });
  });
}, 60_000);

it.each(LAYOUTS)("finishes the unread pages before fetching any $layout history", async ({ size }) => {
  const seed = { runs: [["said", 30], ["notice", 23], ["said", 30]], unread: 53 };
  await inConversation(size, seed, async (page) => {
    // Once the replies land, the opening needs no earlier context.
    expect(await page.evaluate(() => window.__pages)).toMatchObject([
      { after: 30, items: 23 }, { after: 53, items: 30 },
    ]);
    const line = page.locator("#rail-body .thread-unread-line");
    expect(await line.evaluate(el => el.nextElementSibling.dataset.sequence)).toBe("54");
    const top = await page.locator("#agent-rail .rail-head").evaluate(head => head.getBoundingClientRect().bottom);
    expect(Math.abs((await line.boundingBox()).y - top - 12)).toBeLessThan(2);
  });
}, 60_000);

const appendReply = async (page) => {
  await page.evaluate(async () => {
    const { readCached, writeCached } = window.__layoutModules.cache;
    const address = { deviceId: "folded-device", entityId: "folded-run", kind: "thread", sub: "folded-agent" };
    const { value } = await readCached(address);
    const sequence = value.items.at(-1).data.sequence + 1;
    await writeCached(address, { ...value, deliveredSequence: sequence,
      items: [...value.items, { type: "message", data: { id: `m-${sequence}`, sequence, role: "agent", body: "Arrived later" } }] });
  });
  await page.waitForFunction(() => document.querySelector("#rail-body").textContent.includes("Arrived later"));
  await settled(page);
};

it.each(LAYOUTS)("keeps Unread steady on $layout when a reply arrives before older pages", async ({ size }) => {
  const seed = { runs: [["said", 30], ["notice", 59], ["said", 1]], unread: 30, held: [1], overnight: true };
  await inConversation(size, seed, async (page) => {
    const line = page.locator("#rail-body .thread-date-line + .thread-unread-line");
    const first = await line.boundingBox();
    await appendReply(page);
    expect(Math.abs((await line.boundingBox()).y - first.y)).toBeLessThan(2);
    await release(page);
    expect((await page.evaluate(readTimeline)).replies).toBeGreaterThan(2);
    expect(Math.abs((await line.boundingBox()).y - first.y)).toBeLessThan(2);
  });
}, 60_000);

it.each(LAYOUTS)("fills a $layout panel around a folded unread boundary without moving it", async ({ layout, size }) => {
  const seed = { runs: [["said", 30], ["notice", 59], ["said", 1]], unread: 30, held: [1] };
  await inConversation(size, seed, async (page) => {
    const line = page.locator("#rail-body .thread-unread-line");
    const first = await line.boundingBox();
    await release(page);
    await captureLayout(page, `folded-unread-${layout}.png`);
    // Read 61–83 and 84–90 forwards. Two older pages bring back
    // the rest of the fold and ten earlier replies, enough for either screen.
    expect(await page.evaluate(() => window.__pages)).toMatchObject([
      { after: 60, items: 23 }, { after: 83, items: 7 },
      { before: 61, items: 20 }, { before: 41, items: 20 },
    ]);
    expect(await page.evaluate(readTimeline)).toMatchObject({
      pages: 4, messagesRead: 70, replies: 11, fills: true, offersEarlier: true,
    });
    const top = await page.locator("#agent-rail .rail-head").evaluate(head => head.getBoundingClientRect().bottom);
    const bottom = await page.locator("#rail-footer").evaluate(footer => footer.getBoundingClientRect().top);
    const reply = await page.locator('#rail-body [data-sequence="90"]').boundingBox();
    const previous = await page.locator('#rail-body [data-sequence="30"]').boundingBox();
    const landed = await line.boundingBox();
    expect(Math.abs(landed.y - first.y)).toBeLessThan(2);
    expect(previous.y).toBeGreaterThanOrEqual(top);
    expect(landed.y).toBeGreaterThan(previous.y + previous.height);
    expect(landed.y + landed.height).toBeLessThanOrEqual(reply.y);
    expect(reply.y + reply.height).toBeLessThanOrEqual(bottom);
    expect(bottom - reply.y - reply.height).toBeLessThan(60);
    await appendReply(page);
    expect(Math.abs((await line.boundingBox()).y - landed.y)).toBeLessThan(2);
  });
}, 60_000);

it.each([
  { how: "capped", seed: { runs: [["said", 40], ["notice", 300]] }, pages: 11 },
  { how: "failed", seed: { runs: [["said", 30], ["notice", 40]], failing: [1] }, pages: 2 },
].flatMap((stop) => LAYOUTS.map((at) => ({ ...stop, ...at }))))("a later paint on $layout does not restart a $how fill", async ({ size, seed, pages }) => {
  await inConversation(size, seed, async (page) => {
    expect((await page.evaluate(readTimeline)).pages).toBe(pages);
    await appendReply(page);
    expect(await page.evaluate(readTimeline)).toMatchObject({ pages, fills: false, offersEarlier: true });
  });
}, 60_000);
