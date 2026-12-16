import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sidePanelAtRest } from "./hostedChatShell.mjs";
import { loadBrowserModules, mountLayout } from "./layoutHarness.mjs";

export const LAYOUT_DEVICE = "inbox-layout-device";
export const LAYOUT_NOW = new Date("2026-10-16T12:00:00Z");
export const LAYOUT_ROWS = [
  { key: `workspace:${LAYOUT_DEVICE}/live-workspace`, project: "Build", name: "Inbox layout", recent: false },
  { key: `project-agent:${LAYOUT_DEVICE}/live-project`, project: "Build", name: "Build", recent: false },
  { key: "tracker_task:live-layout-task", project: "Build", name: "#629 Make the inbox easier to read", recent: false },
  { key: `workspace:${LAYOUT_DEVICE}/quiet-workspace`, project: "Notes", name: "Saved research", recent: true },
  { key: `project-agent:${LAYOUT_DEVICE}/quiet-project`, project: "Notes", name: "Notes", recent: true },
  { key: "tracker_task:quiet-layout-task", project: "Notes", name: "#628 Keep the current ordering", recent: true },
];
const body = readFileSync(fileURLToPath(new URL("../../index.html", import.meta.url)), "utf8")
  .match(/<body>([\s\S]*)<\/body>/)[1];

export const inboxLayoutModules = {
  app: "src/appState.js", cache: "src/core/localCache.js", tracker: "src/core/trackerCache.js",
  feed: "src/core/taskFeed.js", rail: "src/core/inboxShell.js", inbox: "src/core/inboxView.js",
  contexts: "src/core/deviceContexts.js", theme: "src/core/theme.js",
};

/** A mounted production rail fed entirely by local records. Its fake device
 * session answers no transport, account or bridge and records only row opens.
 * It opens on the Projects face: the grouped Inbox lists only watched chats
 * and tasks, so the workspace, project and capture rows these seeds exercise
 * live on Projects (#1610). */
export async function mountInboxLayout(page, basePath, { captures = false, environments = false, theme = "light" } = {}) {
  await page.clock.setFixedTime(LAYOUT_NOW);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, body, { basePath });
  await loadBrowserModules(page, inboxLayoutModules, basePath);
  await page.evaluate(async ({ deviceId, captures, environments, theme }) => {
    const { app, cache, tracker, feed, rail, inbox, contexts } = window.__layoutModules;
    Object.assign(app.App, { route: { name: "inbox" }, devices: [{ id: deviceId, name: "This computer" }],
      selectedDeviceId: deviceId, deviceFilter: null });
    window.__layoutModules.theme.applyTheme(theme);
    const now = Date.now();
    const minutesAgo = (minutes) => now - minutes * 60_000;
    const projects = [
      { id: "live-project", name: "Build", entity_id: "live-project-run" },
      { id: "quiet-project", name: "Notes", entity_id: "quiet-project-run" },
    ].map((project) => ({ ...project, ...(environments ? {environment_id:"shared"} : {}), project_id: project.id, projectKey: `${deviceId}/${project.id}`, deviceId }));
    const workspace = (id, project, name, age) => ({ id, name, project_id: project.id,
      deviceId, projectKey: project.projectKey, workspaceKey: `${deviceId}/${id}`, entity_id: `${id}-run`,
      status: "ready", managed: true, can_finish: false, finish_blockers: ["dirty"],
      directories: [{ id: "source", source_id: "source", is_git: true }],
      session_started_ms: minutesAgo(age + 30), last_activity_ms: minutesAgo(age),
      work_summary: { pushes: 1, behind: 0, additions: 18, deletions: 3 } });
    const workspaces = [workspace("live-workspace", projects[0], "Inbox layout", 3),
      workspace("quiet-workspace", projects[1], "Saved research", 2000)];
    const conversation = (project, runId, age, unread = 0) => ({ kind: "branch", project_id: project.id,
      projectKey: project.projectKey, deviceId, run_id: runId,
      session_started_ms: minutesAgo(age + 20), last_activity_ms: minutesAgo(age),
      agents: [{ id: `${runId}-agent`, watched: true, working: false, unread_count: unread }] });
    const items = [conversation(projects[0], projects[0].entity_id, 2, 2),
      conversation(projects[1], projects[1].entity_id, 2000, 1),
      ...workspaces.map((row, index) => conversation(projects[index], row.entity_id, index ? 2000 : 3, 1))];
    if (captures) {
      for (const known of [false, true]) for (const quiet of [false, true]) {
        items.push({ kind: "capture", capture_id: `layout-${known ? "known" : "unknown"}-${quiet ? "quiet" : "live"}`,
          title: "Keep capture routing", state: "routed", deviceId,
          created_at: new Date(minutesAgo(quiet ? 2000 : 1)).toISOString(),
          ...(known ? { project_id: projects[0].id, projectKey: projects[0].projectKey,
            routing: { project_id: projects[0].id, kind: "branch", target_id: "build/inbox-layout" } } : {}) });
      }
    }
    const task = (id, number, title, project, age) => ({ id, number, title, project_id: project.id,
      state: "open", status: "in_progress", watched: true, assignee: { kind: "user" },
      unread_count: 0, created_at: new Date(minutesAgo(age + 10)).toISOString(),
      updated_at: new Date(minutesAgo(age)).toISOString() });
    const tasks = [task("live-layout-task", 629, "Make the inbox easier to read", projects[0], 1),
      task("quiet-layout-task", 628, "Keep the current ordering", projects[1], 2000)];
    const address = (kind) => ({ deviceId, entityId: "", kind });
    await cache.writeCached(cache.DEVICES_ADDRESS, app.App.devices);
    if (environments) {
      await cache.writeCached(address("environment-support"), {list:true,createProject:true});
      await cache.writeCached(address("environments"), [{environment_id:"shared",name:"Shared",project_ids:projects.map(project=>project.id)}]);
    }
    await cache.writeCached(address("projects"), projects);
    await cache.writeCached(address("workspaces"), workspaces);
    await cache.writeCached(address("feed"), { items, runs: items, projects, workspaces });
    for (const project of projects) {
      const own = tasks.filter((row) => row.project_id === project.id);
      await tracker.writeTasksRecord(deviceId, project.id, tracker.tasksRecord(own, []));
      for (const task of own) await tracker.writeTaskRecord(deviceId, project.id, task.id, { task, timeline: [] });
    }
    window.__inboxLayoutCalls = [];
    contexts.adoptDeviceSession({ deviceId, call: async (method, params) => {
      window.__inboxLayoutCalls.push({ method, params });
      return {};
    }, close() {}, peer() {}, onCarrier() {}, onPush() {} });
    await rail.initInboxRail();
    inbox.setInboxView("projects");
    await feed.startFeed();
    if (innerWidth <= 900) document.querySelector("#inbox-open").click(); // floats shut: open it as a reader does
  }, { deviceId: LAYOUT_DEVICE, captures, environments, theme });
  await page.locator('[data-key="tracker_task:live-layout-task"]').waitFor({ state: "visible" });
  await page.evaluate(sidePanelAtRest);
}

/** Open each face's existing Recent disclosures without relying on row counts
 * that intentionally changed when project agents moved into their blocks. */
export async function showInboxLayoutFace(page, face) {
  await page.evaluate((face) => window.__layoutModules.inbox.setInboxView(face), face);
  const scopes = await page.locator('#inbox-list [data-recent-toggle][aria-expanded="false"]')
    .evaluateAll((toggles) => toggles.map((toggle) => toggle.dataset.recentToggle));
  for (const scope of scopes) {
    const toggle = page.locator(`#inbox-list [data-recent-toggle="${scope}"]`);
    await toggle.click();
    await page.waitForFunction((scope) => [...document.querySelectorAll("[data-recent-toggle]")]
      .some((node) => node.dataset.recentToggle === scope && node.getAttribute("aria-expanded") === "true"), scope);
  }
  await page.evaluate(() => document.activeElement?.blur());
  await page.mouse.move(0, 0);
  await page.evaluate(() => document.fonts.ready);
}

export async function disposeInboxLayout(page) {
  await page.evaluate(() => {
    const { inbox, feed, contexts } = window.__layoutModules;
    inbox.unmountInboxList();
    feed.stopFeed();
    contexts.resetDeviceContexts();
  });
}
