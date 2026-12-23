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
 *  1, that throw or answer an empty page that still claims more. */
async function seedConversation({ runs, failing = [], stalled = [] }) {
  const { app: { App }, rail: { mountAgentRail }, cache: { writeCached }, events: { greetBridge }, feed: { startFeed }, merge: { stampWorkspace } } = window.__layoutModules;
  const deviceId = "folded-device", entityId = "folded-run", projectId = "folded-project", agentId = "folded-agent";
  const make = {
    said: (sequence) => ({ sequence, role: "agent", body: `Reply ${sequence}` }),
    notice: (sequence) => ({ sequence, role: "user", from_build: true, body: `Notice ${sequence}`,
      from_task: { task_id: `task-${sequence}`, number: sequence, title: `Fixture task ${sequence}` },
      task_notice: { actor: { kind: "agent", agent_id: "worker" }, action: "commented", comment_id: `tc-${sequence}` } }),
  };
  const kinds = runs.flatMap(([kind, count]) => Array(count).fill(kind));
  const history = kinds.map((kind, index) => ({ type: "message", data: { id: `m-${index + 1}`, ...make[kind](index + 1) } }));
  App.devices = [{ id: deviceId, name: "Fixture computer" }];
  App.selectedDeviceId = deviceId;
  await greetBridge(async () => ({ api_version: "3.24.0", capabilities: ["threads.leanActivity"], push_events: false }), { deviceId });
  await writeCached({ deviceId, entityId, kind: "row", sub: "" }, {
    kind: "workspace", entity_id: entityId, run_id: entityId, project_id: projectId, workspace_id: "folded-workspace",
    agents: [{ id: agentId, ordinal: 1, topic: "Folded history", provider: "claude_adk",
      state: "idle", working: false, unread_count: 0, read_through_sequence: history.length }],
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
      const asked = { before: params.before_sequence ?? null, items: 0 };
      window.__pages.push(asked);
      const older = window.__pages.filter(({ before }) => before !== null).length;
      if (asked.before !== null && failing.includes(older)) throw new Error("fixture read failed");
      const eligible = history.filter((item) => asked.before === null || item.data.sequence < asked.before);
      const items = asked.before !== null && stalled.includes(older) ? [] : eligible.slice(-(params.limit ?? 20));
      asked.items = items.length;
      return { items, thread_last_sequence: history.length, thread_total: history.length,
        oldest_sequence: items[0]?.data.sequence, has_more: eligible.length > items.length, activity_digests: [] };
    },
  });
}

/** What the reader sees: the rows but the button, and where they stand. */
const readTimeline = () => {
  const body = document.querySelector("#rail-body");
  const rows = [...body.querySelectorAll(".thread-items > [data-key]")].filter((row) => !row.matches(".thread-earlier"));
  return {
    pages: window.__pages.length,
    messagesRead: window.__pages.reduce((total, page) => total + page.items, 0),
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
