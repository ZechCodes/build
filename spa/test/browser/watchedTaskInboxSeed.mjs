import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sidePanelAtRest } from "./hostedChatShell.mjs";
import { loadBrowserModules, mountLayout } from "./layoutHarness.mjs";

export const WATCH_DEVICE = "watched-task-device";
export const WATCH_PROJECT = "watched-task-project";
export const QUIET_TASK = "quiet-watched-task";
export const ASK_TASK = "asked-watched-task";
const shell = readFileSync(fileURLToPath(new URL("../../index.html", import.meta.url)), "utf8")
  .match(/<body>([\s\S]*)<\/body>/)[1];

/** Cold cached inbox, mounted through its production feed and watch follower.
 * Painting has no session; only the action tests subsequently adopt a fake one. */
export async function mountWatchedTaskInbox(page, basePath, { unread = false, agentChat = false } = {}) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, shell, { basePath });
  await loadBrowserModules(page, {
    app: "src/appState.js", cache: "src/core/localCache.js", tracker: "src/core/trackerCache.js",
    feed: "src/core/taskFeed.js", rail: "src/core/inboxShell.js", inbox: "src/core/inboxView.js",
    rule: "src/core/needsYouRule.js", contexts: "src/core/deviceContexts.js",
  }, basePath);
  await page.evaluate(async ({ deviceId, projectId, quietId, askId, unread, agentChat }) => {
    const { app, cache, tracker, feed, rail, inbox, rule } = window.__layoutModules;
    Object.assign(app.App, { route: { name: "inbox" }, devices: [{ id: deviceId, name: "This computer" }],
      selectedDeviceId: deviceId, deviceFilter: null });
    const project = { id: projectId, project_id: projectId, name: "Build", deviceId, projectKey: `${deviceId}/${projectId}`,
      entity_id: "watched-project-run" };
    // Keep fixture activity recent relative to the page's clock.
    const now = Date.now();
    const minutesAgo = (count) => new Date(now - count * 60_000).toISOString();
    const makeTask = (id, number, title, over = {}) => ({
      id, number, title, project_id: projectId, state: "open", status: "in_progress", watched: true,
      body: "", labels: [], priority: "none", assignee: null, trackers: [], read_through: null,
      links: { workspace_ids: [], branches: [], commits: [], conversation_ids: [], parent_task_id: null },
      created_by: { kind: "user" }, created_at: minutesAgo(9), updated_at: minutesAgo(9),
      ...over,
    });
    const tasks = [
      makeTask(quietId, 475, "Quiet task"),
      makeTask(askId, 476, "Your next choice", { assignee: { kind: "user" },
        created_at: minutesAgo(6), updated_at: minutesAgo(6) }),
      makeTask("review-watched-task", 477, "Agent review", { status: "in_review",
        created_at: minutesAgo(3), updated_at: minutesAgo(3) }),
      makeTask("done-watched-task", 478, "Completed inbox work", { status: "done", done_at: minutesAgo(2) }),
      makeTask("closed-watched-task", 479, "Closed inbox work", { state: "closed", closed_at: minutesAgo(1) }),
      makeTask("unwatched-task", 480, "Unwatched inbox work", { watched: false }),
    ];
    await cache.writeCached(cache.DEVICES_ADDRESS, app.App.devices);
    const address = (kind) => ({ deviceId, entityId: "", kind });
    await cache.writeCached(address("projects"), [project]);
    await cache.writeCached(address("workspaces"), []);
    const owner = { kind: "branch", deviceId, project_id: projectId, projectKey: project.projectKey,
      run_id: project.entity_id, agents: [{ id: "watched-project-agent", watched: true, working: false, unread_count: 0 }] };
    if (agentChat) {
      const agent = owner.agents[0];
      Object.assign(agent, { topic: "Agent detour", ordinal: 1, provider: "codex", unread_count: 1 });
      Object.assign(owner, { kind: "project", entity_id: project.entity_id, pinned_agent_id: agent.id });
      const scope = { deviceId, entityId: project.entity_id };
      await cache.writeCached({ ...scope, kind: "row" }, owner);
      await cache.writeCached({ ...scope, kind: "thread", sub: agent.id }, {
        items: [{ type: "message", data: { sequence: 1, role: "agent", body: "Agent response" } }], deliveredSequence: 1,
      });
    }
    await cache.writeCached(address("feed"), { items: [owner], runs: [owner], projects: [project], workspaces: [] });
    await tracker.writeTasksRecord(deviceId, projectId, tracker.tasksRecord(tasks, []));
    for (const task of tasks) {
      const timeline = unread && task.id === quietId ? [{ type: "comment", id: "tc-0001", task_id: quietId,
        author: { kind: "agent", id: "watched-project-agent" }, body: "A task update", refs: [],
        mentions_user: false, notifies_user: false, created_at: task.created_at }] : [];
      await tracker.writeTaskRecord(deviceId, projectId, task.id, tracker.taskRecord(task, timeline));
    }
    await rule.rememberNeedsYouRule(deviceId, { tasks: { commentUserNotifies: true } });
    await rail.initInboxRail();
    // Watched task entries, their eye and byAnchor order live on Projects; the
    // grouped Inbox lists each as a conversation row (#1610).
    inbox.setInboxView("projects");
    await feed.startFeed();
    if (innerWidth <= 900) document.querySelector("#inbox-open").click(); // floats shut: open it as a reader does
    window.__watchedTaskFixture = tasks;
  }, { deviceId: WATCH_DEVICE, projectId: WATCH_PROJECT, quietId: QUIET_TASK, askId: ASK_TASK, unread, agentChat });
  await page.locator(`[data-key="tracker_task:${ASK_TASK}"]`).waitFor({ state: "visible" });
  await page.evaluate(sidePanelAtRest);
  await page.evaluate(() => document.fonts.ready);
}

/** Keep unwatch pending to inspect the optimistic cache write, then optionally
 * refuse it to exercise restoration. No bridge, network or account is involved. */
export async function adoptWatchedTaskSession(page) {
  await page.evaluate((deviceId) => {
    window.__watchedTaskCalls = [];
    const call = (method, params) => {
      window.__watchedTaskCalls.push({ method, params });
      if (method === "tasks.unwatch") return new Promise((resolve, reject) => {
        window.__settleWatchedTaskUnwatch = { resolve, reject };
      });
      return new Promise(() => {});
    };
    window.__layoutModules.contexts.adoptDeviceSession({ deviceId, call,
      close() {}, peer() {}, onCarrier() {}, onPush() {} });
  }, WATCH_DEVICE);
}

export async function disposeWatchedTaskInbox(page) {
  await page.evaluate(() => {
    const { inbox, feed, contexts } = window.__layoutModules;
    inbox.unmountInboxList();
    feed.stopFeed();
    contexts.resetDeviceContexts();
  });
}
