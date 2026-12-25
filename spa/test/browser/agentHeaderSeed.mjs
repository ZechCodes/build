import { loadBrowserModules } from "./layoutHarness.mjs";
import { mountNavigationBreadcrumbs, navigationFixtureModules } from "./navigationBreadcrumbSeed.mjs";

export const agentHeaderModules = { shell: "src/core/shell.js", contexts: "src/core/deviceContexts.js" };
export const agentHeaderModuleGroups = [navigationFixtureModules(true), agentHeaderModules].map(Object.values);

// Production toolbar, inbox, layout controller and conversation host, with the
// shell standing the page's own agent chat up from cached fixture data (the
// route names the agent, as a conversation link does). No device session or
// bridge is opened. `layout` is the saved layout preference; Workspace keeps
// the toolbar's inbox button on the page at every width.
export async function mountAgentHeader(page, basePath, { theme = "light", kind = "project", layout = "workspace" } = {}) {
  await mountNavigationBreadcrumbs(page, basePath, { theme, kind, inboxHeader: true, layout });
  await standHeaderChat(page, basePath, kind);
  await page.evaluate(() => {
    document.querySelector("#inbox-open").classList.add("has-attention");
    document.querySelector(".inbox-open-count").textContent = "2";
  });
  await page.evaluate(() => document.fonts.ready);
}

// The chat itself, over a breadcrumb fixture mounted with the real inbox
// shell: it turns the single panel to the conversation, opening a floating one.
export async function standHeaderChat(page, basePath, kind = "project") {
  await page.evaluate(() => { window.__headerNavigation = window.__layoutModules; });
  await loadBrowserModules(page, agentHeaderModules, basePath);
  await page.evaluate(async (kind) => {
    Object.assign(window.__layoutModules, window.__headerNavigation);
    const { app, shell, contexts, cache } = window.__layoutModules;
    const entityId = kind === "workspace" ? "current" : "build";
    // The record that names the conversation's owner: the shell finds a
    // project's there before its rail goes up.
    const address = { deviceId: "nav-device", entityId: "", kind: kind === "workspace" ? "workspaces" : "projects" };
    const owned = kind === "workspace" ? "current" : "build";
    const rows = (await cache.readCached(address)).value;
    await cache.writeCached(address, rows.map((row) => row.id === owned
      ? { ...row, entity_id: entityId, ...(kind === "workspace" ? {} : { project_id: "build" }) } : row));
    await cache.writeCached({ deviceId: "nav-device", entityId, kind: "row" }, {
      kind, entity_id: entityId, project_id: "build", workspace_id: kind === "workspace" ? "current" : null, agents: [{
        id: "header-agent", ordinal: 1, provider: "claude_adk", state: "live",
        name: "Build reviewer", topic: "Bridge roll and #564", model: "claude-opus-5",
        watched: true, working: false, unread_count: 0, has_terminal: false,
      }],
    });
    // A workspace chat learns its project's name from the cached project list,
    // which finds the row by `project_id`, as the bridge's own rows carry it.
    if (kind === "workspace") {
      const projectList = { deviceId: "nav-device", entityId: "", kind: "projects" };
      const projects = (await cache.readCached(projectList)).value;
      await cache.writeCached(projectList, projects.map((project) => ({ ...project, project_id: project.id })));
    }
    contexts.knownDeviceContext("nav-device");
    shell.standShell({ ...app.App.route, agent: "header-agent" });
  }, kind);
  // The lone agent of a project is its own agent, and wears its project's badge.
  const icon = kind === "workspace" ? "claude_adk" : "project";
  await page.waitForSelector(`#conversation-host[data-conversation="agent"] .rail-head [data-harness-icon="${icon}"]`);
  await page.waitForFunction(() => document.querySelector(".rail-who-work")?.textContent === "Bridge roll and #564");
  // The bar names the project once the cached list has been read.
  await page.waitForSelector("#conversation-host .rail-head .chat-head-project", { state: "attached" });
}
