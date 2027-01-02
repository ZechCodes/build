// A long Backlog of unread tasks opens, saves what it shows once and goes
// quiet (#2255). Counted at IndexedDB itself, so no path can hide a load.
import { expect, it } from "vitest";
import { loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";

const TASKS = 600;
const LIST_LOADS = 12;

async function mountBacklog(page, basePath) {
  await mountLayout(page, '<main id="tasks"></main>', {
    basePath, styles: `@import url("${basePath}src/styles/tasks.css"); body{display:block}`,
  });
  await page.evaluate(() => {
    const seen = window.__storage = { listLoads: 0, saves: new Set(), rowsSaved: 0, paints: 0 };
    const isList = (key) => String(key).includes("|tracker-tasks|") || String(key).endsWith("|tracker-tasks");
    const isNote = (key) => String(key).includes("|tracker-task-reads|");
    const { get, put } = IDBObjectStore.prototype;
    IDBObjectStore.prototype.get = function counted(key) {
      if (isList(key)) seen.listLoads += 1;
      return get.call(this, key);
    };
    IDBObjectStore.prototype.put = function counted(value, key) {
      if (isNote(key)) { seen.rowsSaved += 1; seen.saves.add(this.transaction); }
      return put.call(this, value, key);
    };
  });
  await loadBrowserModules(page, {
    cache: "src/core/trackerCache.js", authority: "src/core/taskContentAuthority.js",
    local: "src/core/localCache.js", order: "src/core/taskReadOrder.js", tasksPane: "src/core/trackerTasksPane.js",
  }, basePath);
  await page.evaluate(async (count) => {
    const { cache, authority, tasksPane } = window.__layoutModules;
    const tasks = Array.from({ length: count }, (_, index) => ({
      id: `task-${index}`, project_id: "proj-1", number: index + 1, title: `Unread task ${index + 1}`,
      state: "open", status: "backlog", priority: "none", labels: [], assignee: null, watched: true, unread_count: 2,
      links: { workspace_ids: [], branches: [], commits: [], conversation_ids: [], parent_task_id: null },
      created_by: { kind: "user" }, created_at: "2026-08-21T10:00:00Z", updated_at: "2026-08-21T10:00:00Z",
    }));
    const contentRead = await authority.captureTaskContentRead(cache.tasksAddress("dev-1", "proj-1"), { revalidate: "full" });
    await cache.writeTasksRecord("dev-1", "proj-1", cache.tasksRecord(tasks, [], contentRead.readOrder), { contentRead });
    Object.assign(window.__storage, { listLoads: 0, rowsSaved: 0, saves: new Set() });
    window.__pane = tasksPane.mountTasksPane(document.querySelector("#tasks"), {
      deviceId: "dev-1", projectId: "proj-1", projectName: "Build", projectKey: "dev-1|proj-1",
      feed: () => { window.__storage.paints += 1; return { projects: [], workspaces: [], items: [] }; },
      callRpc: () => new Promise(() => {}), catalog: () => ({ providers: [] }), navigate: () => {},
    });
  }, TASKS);
  await page.locator('[data-dashboard-tab="backlog"]').click();
}

const storage = (page) => page.evaluate(() => {
  const { listLoads, rowsSaved, paints, saves } = window.__storage;
  return { listLoads, rowsSaved, paints, saves: saves.size };
});

/** The counts once nothing has moved for a second. Gives up as soon as the
 *  list has been loaded far too often, before the page can fill the machine. */
async function whenQuiet(page) {
  let last = await storage(page);
  for (let still = 0; still < 10;) {
    await page.waitForTimeout(100);
    const now = await storage(page);
    if (now.listLoads > LIST_LOADS) return now;
    still = JSON.stringify(now) === JSON.stringify(last) ? still + 1 : 0;
    last = now;
  }
  return last;
}

it("opens 600 unread tasks with a few list loads and one save a paint, then goes quiet", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountBacklog(page, basePath);
    const row = (number) => page.locator(`[data-task="task-${number}"]`);
    await row(0).waitFor();
    await page.waitForFunction(() => window.__storage.rowsSaved > 0);
    const opened = await whenQuiet(page);
    expect(opened.listLoads).toBeLessThanOrEqual(LIST_LOADS);
    expect(opened.saves).toBeLessThanOrEqual(2);
    expect(opened.rowsSaved).toBe(TASKS);

    // The same rows drawn again are already saved.
    await page.evaluate(() => window.__pane.feedMoved());
    const redrawn = await whenQuiet(page);
    expect(redrawn.paints).toBeGreaterThan(opened.paints);
    expect({ ...redrawn, paints: 0 }).toEqual({ ...opened, paints: 0 });

    // A read mark still takes the bubble off, and only that row is saved for it.
    expect(await row(3).locator(".task-unread").textContent()).toBe("2");
    await page.evaluate(async () => {
      const { cache, authority } = window.__layoutModules;
      const contentRead = await authority.captureTaskContentRead(cache.tasksAddress("dev-1", "proj-1"), { revalidate: "full" });
      const record = await cache.readTasksRecord("dev-1", "proj-1");
      await cache.writeTasksRecord("dev-1", "proj-1", cache.tasksRecord(record.tasks.map((task) =>
        task.id === "task-3" ? { ...task, unread_count: 0, read_through: "tc-9" } : task), [], contentRead.readOrder), { contentRead });
    });
    await row(3).locator(".task-unread").waitFor({ state: "detached" });
    const read = await whenQuiet(page);
    expect(read.rowsSaved).toBe(TASKS + 1);
    expect(read.listLoads - redrawn.listLoads).toBeLessThanOrEqual(LIST_LOADS);
  }, { width: 390, height: 844 });
}, 60_000);
