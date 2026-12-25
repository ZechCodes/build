import { loadBrowserModules, mountLayout } from "./layoutHarness.mjs";

const states = (counts) => Object.entries(counts).flatMap(([status, number]) => Array(number).fill({ status }));

/** One relationship's progress from how many tasks it has in each status. */
export const progressOf = (counts) => {
  const all = states(counts);
  return { done: counts.done ?? 0, total: all.length, states: all.slice(0, 50) };
};

export const MIXED = {
  blockers: progressOf({ done: 2, in_progress: 1, open: 2 }),
  subtasks: progressOf({ done: 12, in_progress: 2, in_review: 1, open: 6 }),
  dependents: progressOf({ done: 1, in_progress: 1, open: 2, not_a_status: 1 }),
};

export const progressTask = (number, title, progress, over = {}) => ({
  id: `t-${number}`, number, title, project_id: "proj-1", state: "open", status: "in_progress", priority: "medium",
  labels: [], assignee: { kind: "agent", agent_id: "worker" }, watched: true, progress,
  created_at: "2026-12-20T09:00:00Z", updated_at: "2026-12-20T09:00:00Z", ...over,
});

/** The project's tasks painted from the cache alone, as a board or a Dashboard. */
export async function mountProgress(page, basePath, { tasks, view = "board", theme = "dark" }) {
  await mountLayout(page, '<main id="tasks"></main>', {
    basePath, styles: `@import url("${basePath}src/styles/tasks.css"); body{display:block}`,
  });
  await loadBrowserModules(page, {
    cache: "src/core/trackerCache.js", support: "src/core/taskSubtaskSupport.js", tasksPane: "src/core/trackerTasksPane.js",
  }, basePath);
  await page.evaluate(async ({ tasks, view, theme }) => {
    const { cache, support, tasksPane } = window.__layoutModules;
    document.documentElement.dataset.theme = theme;
    const columns = [{ id: "in_progress", name: "In progress" }, { id: "done", name: "Done" }];
    window.__writeTasks = (next) => cache.writeTasksRecord("dev-1", "proj-1", { tasks: next, columns });
    await window.__writeTasks(tasks);
    await support.rememberSubtaskSupport("dev-1", { tasks: { subtasks: true, listSubtasks: true } });
    window.__pane = tasksPane.mountTasksPane(document.querySelector("#tasks"), {
      deviceId: "dev-1", projectId: "proj-1", projectKey: "dev-1/proj-1", view,
      feed: () => ({ projects: [], workspaces: [], items: [] }), callRpc: () => new Promise(() => {}),
      catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }), navigate: () => {},
    });
  }, { tasks, view, theme });
  if (view === "dashboard") await page.locator('[data-dashboard-tab="active"]').click();
  await page.locator(".task-progress").first().waitFor();
}
