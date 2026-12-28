import { expect, it } from "vitest";
import { columns, task } from "../trackerWireFixture.js";
import { captureLayout, loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

const saved = [
  ["open", "in_review", "Review upload recovery"],
  ["approved", "in_review", "Review cache observation fences"],
  ["changes_requested", "in_progress", "Review the file picker"],
  ["merged", "done", "Review task reply links"],
  ["closed", "done", "Review the task filters"],
].map(([status, column, title], index) => task({
  id: `task-layout-${index}`, number: 408 + index, title, status: column, assignee: { kind: "user" },
  review_summary: { task_id: `task-layout-${index}`, workspace_id: "ws-layout", version: 3, status },
}));

async function mountCachedSearch(page, basePath) {
  await mountLayout(page, '<main id="tasks"></main>', {
    basePath, styles: `@import url("${basePath}src/styles/tasks.css"); body{display:block} #tasks{margin:16px;min-width:0;max-width:none;padding:0}`,
  });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "dark";
    document.head.prepend(Object.assign(document.createElement("meta"), { name: "viewport", content: "width=device-width, initial-scale=1" }));
  });
  await loadBrowserModules(page, {
    pane: "src/core/trackerTasksPane.js", cache: "src/core/trackerCache.js",
  }, basePath);
  await page.evaluate(async ({ tasks, columns }) => {
    const { pane, cache } = window.__layoutModules;
    await cache.writeTasksRecord("pr-summary-layout", "p1", cache.tasksRecord(tasks, columns, 1));
    // Hold reads unanswered: the saved list must paint before any RPC result.
    const unansweredRead = new Promise(() => {});
    window.__taskPane = pane.mountTasksPane(document.querySelector("#tasks"), {
      deviceId: "pr-summary-layout", projectId: "p1", projectKey: "pr-summary-layout|p1", projectName: "Build",
      feed: () => ({ projects: [], items: [], workspaces: [] }),
      callRpc: () => unansweredRead,
      catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }), navigate: () => {},
    });
  }, { tasks: saved, columns: columns() });
  await page.locator("[data-task-search]").fill("Review");
  await page.locator('.task-row[data-task="task-layout-0"] .task-review-summary').waitFor();
}

for (const { label, width } of [{ label: "desktop", width: 1440 }, { label: "mobile", width: 390 }]) {
  it(`shows cached PR statuses in search results on ${label}`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      await mountCachedSearch(page, basePath);
      const summaries = () => page.locator(".task-review-summary").evaluateAll((nodes) => nodes.map((node) => node.textContent.trim()).sort());
      expect(await summaries()).toEqual(["Approved", "Changes requested", "Open"]);
      const size = await page.evaluate(() => ({ viewport: innerWidth, page: document.documentElement.scrollWidth }));
      expect(size.page, JSON.stringify(size)).toBeLessThanOrEqual(size.viewport + 1);
      await page.locator('.task-row[data-task="task-layout-0"]').scrollIntoViewIfNeeded();
      await captureLayout(page, `task-pr-search-${label}.png`);

      await page.evaluate(async ({ tasks, columns }) => {
        const { cache } = window.__layoutModules;
        window.__keptTaskRow = document.querySelector('[data-task="task-layout-0"]');
        const next = tasks.map((task) => task.id === "task-layout-0"
          ? { ...task, review_summary: { ...task.review_summary, version: 4, status: "changes_requested" } } : task);
        await cache.writeTasksRecord("pr-summary-layout", "p1", cache.tasksRecord(next, columns, 2));
      }, { tasks: saved, columns: columns() });
      await page.waitForFunction(() => document.querySelector('[data-task="task-layout-0"] .task-review-summary')?.textContent.trim() === "Changes requested");
      expect(await page.evaluate(() => document.querySelector('[data-task="task-layout-0"]') === window.__keptTaskRow)).toBe(true);
      // A review verdict does not change the underlying task's status.
      expect(await page.locator('[data-task="task-layout-0"] .task-status').textContent()).toContain("In review");
      const status = page.locator('[data-filter-menu="status"]');
      for (const [value, summary] of [["done", "Merged"], ["closed", "Closed"]]) {
        await status.locator(".fmenu-press").click();
        await status.locator(`[data-value="${value}"]`).click();
        await expect.poll(summaries).toEqual([summary]);
      }
      await page.evaluate(() => window.__taskPane.dispose());
    }, { width, height: 850, plugins: [deviceShim] });
  }, 60_000);
}
