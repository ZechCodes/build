import { expect, it } from "vitest";
import answer from "../../../fixtures/api/v1/tasks.get.json";
import { waitForAsync } from "./asyncPageWait.mjs";
import { loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

const pane = "#task-pane";
const visible = '[data-comment-id="tc-70"]';
const older = "[data-task-timeline-older]";

async function mountHistory(page, basePath, disjoint) {
  await mountLayout(page, '<div id="tabbody" class="flush"><div id="task-pane" class="task-surface"></div></div>', {
    basePath,
    styles: `@import url("${basePath}src/styles/tasks.css"); @import url("${basePath}src/styles/surfaces.css");
      html,body{height:100%;margin:0} body{display:block} #tabbody{height:100%}`,
  });
  await loadBrowserModules(page, {
    cache: "src/core/trackerCache.js", taskPage: "src/core/trackerTaskPage.js", events: "src/core/changeEvents.js",
  }, basePath);
  await page.evaluate(async ({ task, disjoint }) => {
    const { cache, taskPage, events } = window.__layoutModules;
    const scope = { deviceId: "history-device", projectId: "proj-1", taskId: task.id };
    const feed = { projects: [{ id: scope.projectId, name: "Build", projectKey: "history-device/proj-1" }], workspaces: [], items: [] };
    const comment = (number, id = `tc-${number}`) => ({
      type: "comment", id, body: `Comment ${number}`, author: task.assignee, attachments: [],
      created_at: new Date(Date.UTC(2027, 0, 1, 0, 0, number * 2)).toISOString(),
    });
    const comments = Array.from({ length: disjoint ? 300 : 200 }, (_, i) => comment(i + 1));
    const cached = { task, timeline: comments.slice(50, 200), has_more: true, next_cursor: "retired", timeline_incarnation: "one" };
    if (!disjoint) comments.splice(151, 0, comment(151.5, "tc-backdated"));
    const read = () => cache.readTaskRecord(scope.deviceId, scope.projectId, scope.taskId);
    const release = Promise.withResolvers();
    const state = { read, expected: comments.map((row) => row.id), calls: [], retryPaused: false, release: release.resolve };
    const pageAt = (end) => {
      const start = Math.max(0, end - 50);
      return { ...cached, timeline: comments.slice(start, end), has_more: start > 0,
        next_cursor: start ? `v2:${start}` : null, timeline_history_basis: "renewed" };
    };
    let refused = false;
    const callRpc = async (method, params) => {
      if (method !== "tasks.get") return {};
      state.calls.push(params.before ?? null);
      if (!params.before) return refused ? pageAt(comments.length) : cached;
      if (params.before === "retired") {
        refused = true;
        throw Object.assign(new Error("Read newest history again"), { code: "invalid_cursor" });
      }
      if (!state.retryPaused) { state.retryPaused = true; await release.promise; }
      return pageAt(Number(params.before.slice(3)));
    };
    await cache.writeTaskRecord(scope.deviceId, scope.projectId, scope.taskId, cached);
    await events.greetBridge(async () => ({ api_version: "3.70.0", capabilities: ["tasks.timelinePaged"], push_events: false }), scope);
    state.mounted = taskPage.mountTaskPage(document.querySelector("#task-pane"), {
      ...scope, projectKey: "history-device/proj-1", feed: () => feed, callRpc, navigate: () => {},
      catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }),
    });
    window.__history = state;
  }, { task: answer.result.task, disjoint });
  await page.waitForFunction(() => window.__history.calls.length > 0 && document.querySelectorAll("#task-pane .task-comment").length === 150);
}

const offset = (page) => page.evaluate(({ pane, visible }) => {
  const row = document.querySelector(visible);
  return row ? row.getBoundingClientRect().top - document.querySelector(pane).getBoundingClientRect().top : null;
}, { pane, visible });

it.each([false, true])("keeps the reader's position through cursor renewal (disjoint %s)", async (disjoint) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountHistory(page, basePath, disjoint);
    await page.locator(visible).evaluate((row, pane) => {
      const host = document.querySelector(pane);
      host.scrollTop += row.getBoundingClientRect().top - host.getBoundingClientRect().top - 160;
    }, pane);
    const before = await offset(page);
    expect(before).toBeGreaterThan(0);
    const clickOlder = () => page.locator(older).evaluate((button) => button.click());
    await clickOlder();
    await page.waitForFunction(() => window.__history.retryPaused);
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    expect(await offset(page)).toBeCloseTo(before, 0);

    const retryCursor = await page.evaluate(() => window.__history.calls.at(-1));
    await page.evaluate(() => window.__history.release());
    await waitForAsync(page, async (previous) => (await window.__history.read()).next_cursor !== previous, retryCursor);
    expect(await offset(page)).toBeCloseTo(before, 0);
    for (let step = 0; step < 6; step += 1) {
      const cursor = await page.evaluate(async () => (await window.__history.read()).next_cursor);
      if (!cursor) break;
      await clickOlder();
      await waitForAsync(page, async (previous) => (await window.__history.read()).next_cursor !== previous, cursor);
    }
    const result = await page.evaluate(async () => {
      const { timeline, has_more, next_cursor } = await window.__history.read();
      return { actual: timeline.map((row) => row.id), expected: window.__history.expected, has_more, next_cursor };
    });
    expect(result.actual).toEqual(result.expected);
    expect(result).toMatchObject({ has_more: false, next_cursor: null });
    await expect.poll(() => page.locator("#task-pane .task-comment[data-comment-id]")
      .evaluateAll((rows) => rows.map((row) => row.dataset.commentId))).toEqual(result.expected);
    expect(await offset(page)).toBeCloseTo(before, 0);
  }, { plugins: [deviceShim] });
}, 75_000);
