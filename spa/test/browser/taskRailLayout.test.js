import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import { openTaskInfo } from "./taskHeaderControls.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

const task = {
  id: "layout-task", project_id: "layout-project", number: 341, title: "Task details",
  body: Array.from({ length: 24 }, (_, index) => `Section ${index + 1}. The reading column keeps going.`).join("\n\n"),
  state: "open", status: "in_progress", labels: ["ui"], priority: "medium", assignee: null,
  attachments: [], updated_at: "2026-10-02T20:00:00Z",
};

async function mountTask(page, basePath, { linkCount = 0, topInset = 0 } = {}) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, '<main class="task-surface" id="task-surface"></main>', {
    basePath,
    styles: `@import url("${basePath}src/styles/tasks.css");
      body{display:block;margin:0;padding-top:${topInset}px}
      #task-surface{width:100vw;height:calc(100vh - ${topInset}px)}`,
  });
  await loadBrowserModules(page, { cache: "src/core/trackerCache.js", taskPage: "src/core/trackerTaskPage.js" }, basePath);
  await page.evaluate(async ({ record, linkCount: count }) => {
    const { cache, taskPage } = window.__layoutModules;
    const deviceId = "layout-device";
    const projectId = record.project_id;
    record.links = { branches: Array.from({ length: count }, (_, index) => `branch-${index + 1}`) };
    await cache.writeTaskRecord(deviceId, projectId, record.id, { task: record, timeline: [] });
    taskPage.mountTaskPage(document.querySelector("#task-surface"), {
      deviceId, projectId, projectKey: `${deviceId}/${projectId}`, taskId: record.id,
      callRpc: () => new Promise(() => {}), feed: () => ({ workspaces: [], items: [] }),
      catalog: () => ({ providers: [] }), navigate: () => {},
    });
  }, { record: task, linkCount });
  await page.locator(".task-page-head").waitFor({ timeout: 5_000 });
}

const measure = (scrollTop) => {
  const surface = document.querySelector("#task-surface");
  surface.scrollTop = scrollTop;
  const header = surface.querySelector(".task-page-head");
  const main = surface.querySelector(".task-page-main").getBoundingClientRect();
  return {
    scrollTop: surface.scrollTop,
    headerTop: header.getBoundingClientRect().top,
    position: getComputedStyle(header).position,
    mainWidth: main.width,
    mainLeft: main.left,
    mainRight: main.right,
    viewportWidth: innerWidth,
  };
};

it("keeps the task header in view as the centered desktop reading column scrolls", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountTask(page, basePath);
    const before = await page.evaluate(measure, 0);
    const after = await page.evaluate(measure, 300);
    expect(after.scrollTop).toBe(300);
    expect(after.position).toBe("sticky");
    expect(Math.abs(after.headerTop - before.headerTop)).toBeLessThan(2);
    expect(after.mainWidth).toBeLessThanOrEqual(880);
    expect(Math.abs(after.mainLeft - (after.viewportWidth - after.mainRight))).toBeLessThan(4);
    await captureLayout(page, "task-header-sticky-desktop.png");
  }, { width: 1280, height: 800, plugins: [deviceShim] });
}, 30_000);

it("keeps status and linked records reachable in Task info in a short desktop window", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountTask(page, basePath, { linkCount: 24, topInset: 80 });
    const info = await openTaskInfo(page);
    expect(await info.getByLabel("Status").locator('option[value="closed"]').textContent()).toBe("Closed");
    const lastLink = info.getByText("branch-24", { exact: true });
    const before = await lastLink.evaluate((link) => link.getBoundingClientRect().bottom);
    await lastLink.scrollIntoViewIfNeeded();
    const after = await lastLink.evaluate((link) => ({
      bottom: link.getBoundingClientRect().bottom,
      viewportBottom: innerHeight,
    }));
    expect(before).toBeGreaterThan(after.bottom);
    expect(after.bottom).toBeLessThanOrEqual(after.viewportBottom);
    await captureLayout(page, "task-info-short-desktop.png");
  }, { width: 1280, height: 500, plugins: [deviceShim] });
}, 30_000);

it("keeps the mobile task in one column through the end of the timeline", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountTask(page, basePath);
    const after = await page.evaluate(measure, 300);
    expect(after.scrollTop).toBe(300);
    expect(after.mainWidth).toBeLessThanOrEqual(390);
    expect(await page.locator(".task-rail, [data-task-waiting-on], #task-info-scrim").count()).toBe(0);
    await page.evaluate(() => {
      const surface = document.querySelector("#task-surface");
      surface.scrollTop = surface.scrollHeight;
    });
    await captureLayout(page, "task-header-bottom-mobile.png");
  }, { width: 390, height: 800, plugins: [deviceShim] });
}, 30_000);
