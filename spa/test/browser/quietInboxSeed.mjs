// The Inbox as a busy account has it (#639): four projects on one device that
// keeps levels and serves every row action, with a question, an update and
// unread messages among their agents and tasks. Everything comes from the cache.
import { readFileSync } from "node:fs";
import { groupInboxBy } from "./inboxGrouping.mjs";
import { loadBrowserModules, mountLayout } from "./layoutHarness.mjs";

export const quietInboxModules = { layout: "src/core/layoutController.js", app: "src/appState.js", feed: "src/core/taskFeed.js", cache: "src/core/localCache.js",
  tracker: "src/core/trackerCache.js", rail: "src/core/inboxShell.js", theme: "src/core/theme.js",
  alerts: "src/core/alertCache.js", contexts: "src/core/deviceContexts.js" };
const body = readFileSync("index.html", "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const DEVICE = "device";

export const QUIET_VIEWPORTS = Object.freeze([
  { label: "320", width: 320, height: 700, hasTouch: true },
  { label: "phone", width: 390, height: 844, hasTouch: true },
  { label: "tablet", width: 834, height: 1112, hasTouch: true },
  { label: "desktop", width: 1280, height: 900, hasTouch: false },
]);

const task = (projectId, number, title, over = {}) => ({ id: `task-${number}`, project_id: projectId, number, title, level: "messages",
  watched: true, state: "open", status: "in_progress", last_comment_at: `2026-12-25T0${number % 10}:00:00Z`, unread_count: 0, ...over });
const agent = (id, name, over = {}) => ({ id, name, watched: true, level: "messages", provider: "codex_app_server", unread_count: 0,
  last_message_at: "2026-12-25T05:00:00Z", ...over });

const PROJECTS = Object.freeze({
  Finance: { agents: [agent("fin-lead", "Finance lead", { project_role: "coordinator" })],
    tasks: [task("Finance", 21, "Admin financial dashboard", { unread_count: 2 }), task("Finance", 22, "Export the ledger", { status: "in_review" })] },
  Build: { agents: [agent("build-lead", "Build", { project_role: "coordinator", unread_count: 3 }),
    agent("build-inbox", "Quieter Inbox rows", { provider: "claude_adk" }),
    agent("build-busy", "File previews", { provider: "opencode", working: true })],
  tasks: [task("Build", 31, "Fix inbox ordering on devices with long project names"), task("Build", 32, "Send release notes", { snooze: { until: null } })] },
  "Home media": { agents: [agent("media", "Library scan", { unread_count: 4 })], tasks: [] },
  Notes: { agents: [agent("notes", "Drafts")], tasks: [] },
});

// Written out, so that plain node can run the capture script too.
const alert = (id, kind, source, place) => ({ id, revision: 1, kind, state: "open", source, place, title: "Asked here",
  raised_by: { kind: "agent", agent_id: "someone" }, text: "Which one?", holder: { kind: "user" }, created_at: "2026-12-23T09:00:00Z" });
const ALERTS = [
  alert("al-ask", "ask", { kind: "task", task_id: "task-21", comment_id: "tc-21" }, { project_id: "Finance", task_ids: ["task-21"] }),
  alert("al-update", "update", { kind: "agent", entity_id: "run-Build", agent_id: "build-inbox", message_id: "m-1" },
    { project_id: "Build", agent_id: "build-inbox" }),
];

async function paintShell(page, basePath, theme) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, body, { basePath });
  await loadBrowserModules(page, quietInboxModules, basePath);
  await page.evaluate(({ theme, deviceId }) => {
    const { app, theme: themes } = window.__layoutModules;
    Object.assign(app.App, { route: { name: "inbox" }, devices: [{ id: deviceId, name: "Laptop" }], deviceFilter: null, selectedDeviceId: deviceId });
    themes.applyTheme(theme);
  }, { theme, deviceId: DEVICE });
}

const writeRecords = (page) => page.evaluate(async ({ deviceId, seeded, alerts }) => {
  const { cache, tracker, alerts: alertCache } = window.__layoutModules;
  const address = (kind) => ({ kind, deviceId, entityId: "" });
  const projects = Object.keys(seeded).map((id) => ({ id, name: id, project_id: id, projectKey: `${deviceId}/${id}`, deviceId, entity_id: `run-${id}` }));
  const items = projects.map((project) => ({ kind: "branch", project_id: project.id, deviceId, projectKey: project.projectKey,
    run_id: project.entity_id, agents: seeded[project.id].agents }));
  await alertCache.rememberAlertSupport(deviceId, { alerts: { v1: true } });
  await cache.writeCached(address("device-method-support"), { methods: ["inbox.snooze", "inbox.completeChat"] });
  await cache.writeCached(address("projects"), projects);
  await cache.writeCached(address("workspaces"), []);
  await cache.writeCached(address("feed"), { items, runs: [], projects, workspaces: [] });
  for (const { id } of projects) await tracker.writeTasksRecord(deviceId, id, tracker.tasksRecord(seeded[id].tasks, []));
  await alertCache.writeOpenAlerts(deviceId, { alerts, revision: 1 });
}, { deviceId: DEVICE, seeded: PROJECTS, alerts: ALERTS });

/** A device that answers snoozes and otherwise keeps each verb waiting. */
const answerVerbs = (page) => page.evaluate((deviceId) => {
  const { contexts, tracker } = window.__layoutModules;
  window.__verbs = [];
  const taskOf = async (id) => {
    for (const projectId of ["Finance", "Build"]) {
      const found = (await tracker.readTasksRecord(deviceId, projectId)).tasks.find((one) => one.id === id);
      if (found) return found;
    }
    return null;
  };
  const answers = {
    "tasks.snooze": async ({ task_id, until }) => ({ task: { ...await taskOf(task_id), snooze: { until } } }),
    "tasks.unsnooze": async ({ task_id }) => {
      const { snooze: _lifted, ...rest } = await taskOf(task_id);
      return { task: rest };
    },
    "conversation.snooze": async ({ agent_id, until }) => ({ agent_id, snooze: { until } }),
  };
  const call = (method, params) => {
    window.__verbs.push({ method, params });
    return answers[method] ? answers[method](params) : new Promise(() => {});
  };
  contexts.adoptDeviceSession({ deviceId, call, close() {}, peer() {}, onCarrier() {}, onPush() {} });
}, DEVICE);

/** Mount the Inbox from the cache, grouped by project unless `grouping` says otherwise. */
export async function mountQuietInbox(page, basePath, { width, theme = "light", grouping = "projects" }) {
  await paintShell(page, basePath, theme);
  await writeRecords(page);
  await answerVerbs(page);
  await page.evaluate(async () => {
    await window.__layoutModules.rail.initInboxRail();
    await window.__layoutModules.feed.startFeed();
  });
  if (width < 900) await page.locator("#inbox-open").click();
  await groupInboxBy(page, grouping);
  await page.mouse.move(0, 0);
  await rowNamed(page, "Quieter Inbox rows").waitFor();
}

export const rowNamed = (page, name) => page.locator("#inbox-list .conversation-row").filter({ hasText: name });
export const projectNamed = (page, name) => page.locator(`#inbox-list [data-inbox-group="project:${DEVICE}/${name}"]`);
export const verbsSent = (page, method) => page.evaluate((name) => window.__verbs.filter((one) => one.method === name), method);
/** The device's row for one agent changes, as a push would write it. */
export const pushAgent = (page, projectId, agentId, fields) => page.evaluate(async ({ deviceId, projectId, agentId, fields }) => {
  const { cache } = window.__layoutModules;
  const address = { kind: "feed", deviceId, entityId: "" };
  const { value } = await cache.readCached(address);
  const items = value.items.map((item) => (item.project_id !== projectId ? item
    : { ...item, agents: item.agents.map((one) => (one.id === agentId ? { ...one, ...fields } : one)) }));
  await cache.writeCached(address, { ...value, items });
}, { deviceId: DEVICE, projectId, agentId, fields });
