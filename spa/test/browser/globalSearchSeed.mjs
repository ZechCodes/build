import { mountNavigationPicker, navigationPickerModules } from "./navigationPickerSeed.mjs";
import { navigationFixtureModules } from "./navigationBreadcrumbSeed.mjs";
import { loadBrowserModules } from "./layoutHarness.mjs";

const searchModules = { conversation: "src/core/conversationHost.js", trackerCache: "src/core/trackerCache.js" };
export const globalSearchModuleGroups = [navigationFixtureModules(true), navigationPickerModules, searchModules].map(Object.values);

export const HERE = "nav-device";
export const AWAY = "away-device";

/**
 * Two devices with a Build and a Docs project each, over the navigation
 * fixture: the page stands on Workshop, and Laptop holds an agent nobody
 * watches and three tasks. Laptop's Build has no stored task list.
 */
export async function mountGlobalSearch(page, basePath, options = {}) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountNavigationPicker(page, basePath, options);
  await page.evaluate(() => { window.__searchBaseModules = window.__layoutModules; });
  await loadBrowserModules(page, searchModules, basePath);
  await page.evaluate(async ({ here, away }) => {
    Object.assign(window.__layoutModules, window.__searchBaseModules);
    const { cache, trackerCache } = window.__layoutModules;
    const { workspaces } = window.__navigationPickerFixture;
    const at = new Date(Date.now() - 60_000).toISOString();
    const projects = window.__navigationPickerFixture.projects.map((project) => ({ ...project, project_id: project.id, entity_id: `${project.id}-run` }));
    const docs = projects.find(({ id }) => id === "docs");
    const agent = { id: "quiet-agent", name: "Quiet helper", topic: "Release checklist", ordinal: 1, provider: "codex",
      watched: false, working: false, unread_count: 0, last_message_at: at };
    const owner = { kind: "project", entity_id: docs.entity_id, run_id: docs.entity_id, project_id: docs.id,
      projectKey: docs.projectKey, deviceId: away, pinned_agent_id: agent.id, anchor: at, last_activity: at, agents: [agent] };
    const scope = { deviceId: away, entityId: docs.entity_id };
    await cache.writeCached({ ...scope, kind: "row" }, owner);
    await cache.writeCached({ ...scope, kind: "thread", sub: agent.id }, {
      items: [{ type: "message", data: { sequence: 1, role: "agent", body: "Checked on the laptop" } }], deliveredSequence: 1,
    });
    await cache.writeCached({ deviceId: away, entityId: "", kind: "projects" }, projects);
    await cache.writeCached({ deviceId: away, entityId: "", kind: "feed" }, { projects, workspaces, items: [owner], runs: [owner] });
    const task = (project_id, id, number, title) => ({ id, number, title, project_id, state: "open", status: "in_progress",
      watched: false, body: "", labels: [], priority: "none", assignee: null, trackers: [], read_through: null,
      links: { workspace_ids: [], branches: [], commits: [], conversation_ids: [], parent_task_id: null },
      created_by: { kind: "user" }, created_at: at, updated_at: at });
    const store = async (deviceId, projectId, tasks) => {
      await trackerCache.writeTasksRecord(deviceId, projectId, trackerCache.tasksRecord(tasks, []));
      for (const one of tasks) await trackerCache.writeTaskRecord(deviceId, projectId, one.id, trackerCache.taskRecord(one, []));
    };
    await store(here, "build", [task("build", "draft-task", 41, "Draft the announcement")]);
    await store(here, "docs", []);
    await store(away, "docs", [task("docs", "laptop-task", 77, "Print the manual"), task("docs", "later-task", 770, "Bind the manual")]);
  }, { here: HERE, away: AWAY });
}

export const navigations = (page) => page.evaluate(() => window.__navigationHarness.navigations);
export const chosenConversation = (page) => page.evaluate(() => window.__layoutModules.conversation.selectedConversationKey());
