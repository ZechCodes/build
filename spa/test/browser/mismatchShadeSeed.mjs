// The side that does not match is greyed (#470), on the production page: the
// real toolbar, router, shell, layout and conversation host over cached records.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { chatOverviewModuleGroups, loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { sidePanelModules } from "./sidePanelSeed.mjs";

const body = readFileSync(fileURLToPath(new URL("../../index.html", import.meta.url)), "utf8")
  .match(/<body>([\s\S]*)<\/body>/)[1];
const modules = { ...sidePanelModules, files: "src/core/filesUploadActions.js", composer: "src/core/composer.js", tracker: "src/core/trackerCache.js", ring: "src/connectionStatus.js",
  toolbar: "src/core/toolbar.js", conversation: "src/core/conversationHost.js", conversations: "src/core/inboxConversations.js" };
const session = await useLayoutSession([], chatOverviewModuleGroups(modules).map(Object.values));

export const PROJECT = "#/device/dev/project/build";
export const PAYMENTS = `${PROJECT}/workspace/payments/changes`;
export const LANDING = `${PROJECT}/workspace/landing/changes`;
export const SITE = "#/device/dev/project/site";
export const LAPTOP = { width: 1440, height: 900, layoutMode: "two" };
export const IPAD = { width: 1180, height: 820, layoutMode: "one" };
export const IPAD_UPRIGHT = { width: 820, height: 1180, layoutMode: "workspace" };
export const PHONE = { width: 390, height: 760, layoutMode: "workspace" };

/** Runs in the page: two projects with their workspaces and tasks, each agent with a cached
 *  thread that names it. */
async function seed({ hash, layoutMode, theme }) {
  const { app, cache, contexts, feed, layout, shell, toolbar, ui } = window.__layoutModules;
  const deviceId = "dev";
  const now = new Date().toISOString();
  const stamps = { deviceId, project_id: "build", projectKey: "dev/build" };
  const site = { project_id: "site", projectKey: "dev/site" };
  const agent = (id, name, over) => ({ id, name, topic: name, ordinal: 1, provider: "codex", state: "live",
    watched: true, unread_count: 0, ...over });
  const coordinators = [agent("coordinator", "Coordinator"), agent("planner", "Planner", { ordinal: 2, project_role: "worker" })];
  const roster = (entityId, agents, over) => ({ ...stamps, entity_id: entityId, anchor: now, last_activity: now, agents, ...over });
  const rosters = [
    roster("project-run", coordinators, { kind: "project", pinned_agent_id: "coordinator" }),
    roster("payments-run", [agent("builder", "Builder"), agent("checker", "Checker", { ordinal: 2 })], { kind: "workspace", workspace_id: "payments" }),
    roster("landing-run", [agent("writer", "Writer")], { kind: "workspace", workspace_id: "landing" }),
    roster("docs-run", [agent("editor", "Editor")], { kind: "workspace", workspace_id: "docs", ...site }),
  ];
  const workspace = (id, name, over) => ({ ...stamps, id, workspace_id: id, workspaceKey: `dev/${id}`, name, status: "ready",
    entity_id: `${id}-run`, managed: true, directories: [], ...over });
  const workspaces = [workspace("payments", "Payment work"), workspace("landing", "Landing page"), workspace("docs", "Docs", site)];
  const projects = [{ ...stamps, id: "build", name: "Build", entity_id: "project-run" }, { ...stamps, ...site, id: "site", name: "Website" }];
  const write = (kind, value, entityId = "", sub) => cache.writeCached({ deviceId, entityId, kind, sub }, value);
  await cache.writeCached(cache.DEVICES_ADDRESS, [{ id: deviceId, name: "Laptop" }]);
  await write("projects", projects);
  await write("workspaces", workspaces);
  await write("feed", { items: rosters, runs: rosters, projects, workspaces });
  const task = (id, number, title, over) => ({ id, number, title, status: "ready", state: "open", body: "", created_at: now, updated_at: now, ...over });
  await write("tracker-tasks", { columns: [], tasks: [
    task("fix-login", 12, "Fix the login form", { status: "in_progress", assignee: { kind: "agent", agent_id: "builder" } }),
    task("spare", 13, "Nobody has this one"),
    ...Array.from({ length: 14 }, (_, at) => task(`next-${at}`, 20 + at, `${["Tidy the receipts", "Check the refund path when a card has expired and the bank says nothing"][at % 2]}`,
      { updated_at: new Date(Date.now() - (at + 1) * 6e4).toISOString(), assignee: { kind: "agent", agent_id: "builder" }, ...(at === 0 ? { status: "in_review" } : {}) })),
    task("shipped", 9, "Shipped already", { status: "done", assignee: { kind: "agent", agent_id: "builder" } }),
    task("dropped", 8, "Dropped", { state: "closed", assignee: { kind: "agent", agent_id: "builder" } })] }, "build");
  await write("tracker-tasks", { columns: [], tasks: [] }, "site");
  await write("project-agents-support", { projectWorkers: true });
  for (const row of rosters) {
    await write("row", row, row.entity_id);
    if (row.kind === "project") await write("project-agents", row, row.entity_id);
    for (const { id, name } of row.agents) {
      await write("thread", { items: [{ type: "message", data: { sequence: 1, role: "agent", body: `${name} reporting` } }],
        deliveredSequence: 1 }, row.entity_id, id);
    }
  }
  await ui.writeUiRecord(layout.LAYOUT_ADDRESS, { mode: layoutMode });
  Object.assign(app.App, { devices: [{ id: deviceId, name: "Laptop", status: "online" }], selectedDeviceId: deviceId,
    deviceFilter: null, gated: false });
  contexts.knownDeviceContext(deviceId);
  document.documentElement.dataset.theme = theme;
  history.replaceState(null, "", hash);
  await shell.initInboxRail();
  await feed.startFeed();
  app.initRouter();
  await toolbar.initToolbar();
  app.render();
}

export const settled = (page) => page.evaluate(() => new Promise((done) => setTimeout(done, 400)));
export const hashOf = (page) => page.evaluate(() => location.hash);
export const pageShade = (page) => page.locator("#view > .mismatch-shade");
export const chatShade = (page) => page.locator("#conversation-host > .mismatch-shade");
export const note = (shade) => shade.locator("[data-shade-switch]");
export const focusIn = (page, selector) => page.evaluate((at) => Boolean(document.querySelector(at)?.contains(document.activeElement)), selector);

export const HOST = { page: "#view", chat: "#conversation-host" };
export const NAV = { page: "#view-head", agent: "#rail-panel > .rail-head", task: "#task-chat > .task-chat-header" };

export async function onPage({ hash = LANDING, layoutMode, theme = "light", ...viewport }, check) {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(6000);
    await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
    const mount = async () => {
      await mountLayout(page, body, { basePath });
      await loadChatOverviewModules(page, basePath, modules);
      await page.evaluate(seed, { hash, layoutMode, theme });
      await page.locator('#toolbar [data-select="agents"]').waitFor();
      await settled(page);
    };
    await mount();
    await check(page, mount);
  }, viewport);
}

/** Open a chat the way a row of the list does: the page stays where it is. */
export async function openChat(page, name) {
  await page.evaluate(async (wanted) => {
    const { cache, conversation, conversations } = window.__layoutModules;
    const feed = (await cache.readCached({ deviceId: "dev", entityId: "", kind: "feed" })).value;
    conversation.openConversation(conversations.everyAgentRow(feed).find((row) => row.name === wanted));
  }, name);
  await settled(page);
}

export async function openTask(page, taskId) {
  await page.evaluate((id) => window.__layoutModules.conversation.openConversation({
    kind: "task", key: `task:${id}`, taskId: id, deviceId: "dev", projectId: "build", projectKey: "dev/build",
    route: { name: "trackerTask", deviceId: "dev", projectId: "build", taskId: id } }), taskId);
  await settled(page);
}

export async function expectGreyed(page, side) {
  expect({ page: await pageShade(page).isVisible(), chat: await chatShade(page).isVisible() })
    .toEqual({ page: side === "page", chat: side === "chat" });
}
