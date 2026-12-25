// Before and after evidence for #546 and #568: the project's own agent beside a
// workspace agent, in the Inbox, in the Agents menu (idle and working) and in a
// task's discussion, each drawn by its
// production mount over cached fixture data. The chats are captured by
// captureAgentConversation.mjs. Run from spa/:
//   CAPTURE_DIR=/some/dir node test/browser/captureProjectAgentIcon.mjs
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { groupedInboxModules, mountGroupedInbox } from "./groupedInboxSeed.mjs";
import { loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";
import { openAgentsMenu } from "./agentsMenuAccess.mjs";
import { navigationAppShim, navigationFixtureModules } from "./navigationBreadcrumbSeed.mjs";
import { mountNavigationPicker, navigationPickerModules, seedNavigationAgents } from "./navigationPickerSeed.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

const directory = process.env.CAPTURE_DIR || "/tmp/project-agent-icon-evidence";
await mkdir(directory, { recursive: true });

const TASK_MODULES = { cache: "src/core/trackerCache.js", taskPage: "src/core/trackerTaskPage.js", theme: "src/core/theme.js" };
const VIEWPORTS = [["desktop", { width: 1280, height: 800 }], ["phone", { width: 390, height: 844, hasTouch: true }]];
const NOW = "2026-12-10T15:10:00Z";

/** The bridge's own sample task, talked over by its workspace agent and the project's agent. */
async function discussion() {
  const { task } = JSON.parse(await readFile("../fixtures/api/v1/tasks.get.json", "utf8")).result;
  const worker = { ...Object.values(task.identities)[0], name: "Morgan", provider: "claude_adk" };
  const coordinator = { agent_id: "project-coordinator", name: "Project agent", ordinal: 1, workspace_id: null,
    workspace_name: "", provider: "claude_adk", project_role: "coordinator", available: true };
  const identities = { [worker.agent_id]: worker, [coordinator.agent_id]: coordinator };
  const comment = (id, agent, body, extra = {}) => ({ type: "comment", id, body, attachments: [],
    author: agent ? { kind: "agent", agent_id: agent.agent_id } : { kind: "user" },
    created_at: "2026-12-10T15:00:00Z", ...extra });
  return { task: { ...task, watched: false, linked_reviews: [], identities }, timeline: [
    comment("c-1", null, "Can this go out with Saturday's release?"),
    comment("c-2", coordinator, "Yes, if the drop handler is fixed by Friday noon."),
    comment("c-3", worker, "Reproduced: the drop handler writes before the column read settles."),
    comment("c-4", coordinator, "Good. Open the review once the board tests pass.", { reply_to: "c-3" }),
  ] };
}

/** Runs in the page. */
async function openTask(record) {
  const { cache, taskPage } = window.__layoutModules;
  const scope = { deviceId: "device", projectId: record.task.project_id, taskId: record.task.id };
  const projectKey = `${scope.deviceId}/${scope.projectId}`;
  const feed = { projects: [{ id: scope.projectId, deviceId: scope.deviceId, projectKey, name: "Build" }], workspaces: [], items: [] };
  await cache.writeTasksRecord(scope.deviceId, scope.projectId, { tasks: [record.task], columns: [] });
  await cache.writeTaskRecord(scope.deviceId, scope.projectId, scope.taskId, record);
  taskPage.mountTaskPage(document.querySelector("#task-pane"), { ...scope, projectKey, feed: () => feed, navigate: () => {},
    catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }), callRpc: () => new Promise(() => {}) });
}

async function mountDiscussion(page, basePath, record) {
  await page.clock.setFixedTime(new Date(NOW));
  await mountLayout(page, '<div id="tabbody" class="flush"><div id="task-pane" class="task-surface"></div></div>', {
    basePath, styles: `@import url("${basePath}src/styles/tasks.css"); @import url("${basePath}src/styles/surfaces.css");
      html,body{height:100%;margin:0} body{display:block} #tabbody{height:100%}`,
  });
  await loadBrowserModules(page, TASK_MODULES, basePath);
  await page.evaluate(openTask, record);
  await page.locator("#comment-c-4 [data-harness-icon]").first().waitFor();
}

/** Runs in the page: a workspace agent joins the two projects' own agents. */
async function addWorkspaceAgent() {
  const { cache } = window.__layoutModules;
  const address = { kind: "feed", deviceId: "device", entityId: "" };
  const feed = (await cache.readCached(address)).value;
  const workspace = { id: "ws-1", project_id: "Build", projectKey: "device/Build", deviceId: "device",
    entity_id: "run-ws-1", name: "navigation-plan", status: "active" };
  const { last_message_at: lastMessageAt } = feed.items[0].agents[0];
  const owner = { kind: "workspace", project_id: "Build", deviceId: "device", projectKey: workspace.projectKey,
    workspace_id: workspace.id, run_id: workspace.entity_id, entity_id: workspace.entity_id,
    agents: [{ id: "ws-agent", watched: true, unread_count: 1, provider: "claude_adk", name: "Morgan", last_message_at: lastMessageAt }] };
  await cache.writeCached({ ...address, kind: "workspaces" }, [workspace]);
  await cache.writeCached(address, { ...feed, items: [...feed.items, owner], workspaces: [workspace] });
}

async function shootThemes(page, name) {
  await page.evaluate(() => document.fonts.ready);
  for (const theme of ["light", "dark"]) {
    // The badge's colours are painted by the theme module, not by the stylesheet.
    await page.evaluate((value) => {
      const { theme: painter, appearance } = window.__layoutModules;
      (painter || appearance).applyTheme(value);
    }, theme);
    await page.screenshot({ path: join(directory, `${name}-${theme}.png`), animations: "disabled" });
  }
}

const record = await discussion();
const inbox = await openLayoutSession({ moduleGroups: [Object.values(groupedInboxModules)] });
try {
  for (const [label, viewport] of VIEWPORTS) {
    await inbox.withPage(async ({ page, basePath }) => {
      await mountGroupedInbox(page, basePath, label === "phone");
      await page.evaluate(addWorkspaceAgent);
      await page.locator(".conversation-row", { hasText: "Morgan" }).waitFor({ timeout: 5000 });
      await page.locator("#inbox-list").getByRole("button", { name: /^Working/ }).click();
      await shootThemes(page, `inbox-${label}`);
    }, viewport);
  }
} finally { await inbox.close(); }
const tasks = await openLayoutSession({ plugins: [deviceShim], moduleGroups: [Object.values(TASK_MODULES)] });
try {
  for (const [label, viewport] of VIEWPORTS) {
    await tasks.withPage(async ({ page, basePath }) => {
      await mountDiscussion(page, basePath, record);
      await shootThemes(page, `task-${label}`);
    }, viewport);
  }
} finally { await tasks.close(); }
const menu = await openLayoutSession({ plugins: [navigationAppShim],
  moduleGroups: [navigationFixtureModules(true), navigationPickerModules].map(Object.values) });
try {
  for (const [label, viewport] of VIEWPORTS) {
    for (const [state, working] of [["idle", false], ["working", true]]) {
      await menu.withPage(async ({ page, basePath }) => {
        await mountNavigationPicker(page, basePath);
        await seedNavigationAgents(page, { rosters: {
          project: [{ id: "lead", name: "Lead", project_role: "coordinator", ageMinutes: 1, working },
            { id: "astra", name: "Astra", project_role: "worker", provider: "codex", ageMinutes: 3, working }],
          current: [{ id: "builder", name: "Builder", ageMinutes: 5, working }],
        } });
        await openAgentsMenu(page);
        await shootThemes(page, `agents-menu-${state}-${label}`);
      }, viewport);
    }
  }
} finally { await menu.close(); }
