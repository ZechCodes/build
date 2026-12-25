import { expect, it } from "vitest";
import unwatchFixture from "../../../fixtures/api/v1/tasks.unwatch.json";
import { waitForAsync } from "./asyncPageWait.mjs";
import { actionsAreReachable, pressRowAction, revealActions, rowAction } from "./inboxRowPress.mjs";
import { captureLayout, withLayoutPage } from "./layoutHarness.mjs";
import { expandInboxGroup, groupInboxBy, inboxTaskSelector, projectGroup } from "./inboxGrouping.mjs";
import { ASK_TASK, QUIET_TASK, WATCH_DEVICE, WATCH_PROJECT, adoptWatchedTaskSession,
  disposeWatchedTaskInbox, mountWatchedTaskInbox } from "./watchedTaskInboxSeed.mjs";

const rowFor = (page, id) => page.locator(`#inbox-list ${inboxTaskSelector(id)}`);
const listProject = page => projectGroup(page, `${WATCH_DEVICE}/${WATCH_PROJECT}`);

for (const { label, width, height, hasTouch } of [
  { label: "desktop", width: 1280, height: 720, hasTouch: false },
  { label: "phone", width: 390, height: 760, hasTouch: true },
]) {
  it(`paints watched tasks from cache with the same task actions in both groupings on ${label}`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      await page.clock.setFixedTime(new Date("2026-10-12T12:00:00Z"));
      await mountWatchedTaskInbox(page, basePath);
      const list = page.locator("#inbox-list");
      for (const id of ["idle", "done", "closed"]) await expandInboxGroup(list.locator(`[data-inbox-group="${id}"]`));
      const shown = ["review-watched-task", ASK_TASK, QUIET_TASK, "done-watched-task", "closed-watched-task"];
      for (const id of shown) await rowFor(page, id).waitFor();
      expect(await list.locator('.conversation-row[data-kind="task"]').count()).toBe(shown.length);
      expect(await rowActionsAreUsable(page, ASK_TASK, { hasTouch })).toBe(true);
      expect(await rowFor(page, ASK_TASK).textContent()).toContain("Assigned to you");
      await captureLayout(page, `watched-task-inbox-by-status-${label}.png`);

      // Grouped by project, a Done or Closed task leaves its project (#201).
      await groupInboxBy(page, "projects");
      await expandInboxGroup(listProject(page));
      const active = shown.slice(0, 3);
      for (const id of active) await rowFor(page, id).waitFor();
      expect(await listProject(page).locator('.conversation-row[data-kind="task"]').count()).toBe(active.length);
      for (const id of ["done-watched-task", "closed-watched-task"]) expect(await rowFor(page, id).count()).toBe(0);
      expect(await rowActionsAreUsable(page, ASK_TASK, { hasTouch })).toBe(true);
      expect(await rowFor(page, ASK_TASK).textContent()).toContain("Assigned to you");
      expect(await rowFor(page, "unwatched-task").count()).toBe(0);
      expect(await page.evaluate(() => window.__layoutModules.contexts.liveContexts().length)).toBe(0);
      await captureLayout(page, `watched-task-inbox-by-project-${label}.png`);
      await disposeWatchedTaskInbox(page);
    }, { width, height, hasTouch });
  }, 30_000);

  it(`unwatches from a project group and restores a refused watch on ${label}`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      await mountWatchedTaskInbox(page, basePath, { unread: true });
      await groupInboxBy(page, "projects");
      await expandInboxGroup(listProject(page));
      await rowFor(page, QUIET_TASK).waitFor();
      await page.waitForFunction(() => document.querySelector(".inbox-open-count").textContent === "1");
      await adoptWatchedTaskSession(page);
      const row = rowFor(page, QUIET_TASK);
      await revealActions(page, row, { hasTouch });
      await captureLayout(page, `watched-task-inbox-row-actions-${label}.png`);
      await pressRowAction(page, row, "unwatch", { hasTouch });
      await page.waitForFunction(() => Boolean(window.__settleWatchedTaskUnwatch));
      await page.waitForFunction(() => document.querySelector(".inbox-open-count").textContent === "");
      expect(await rowFor(page, QUIET_TASK).count()).toBe(0);
      expect(await page.evaluate(async ({ deviceId, projectId, taskId }) => {
        const record = await window.__layoutModules.tracker.readTasksRecord(deviceId, projectId);
        return record.tasks.find((task) => task.id === taskId).watched;
      }, { deviceId: WATCH_DEVICE, projectId: WATCH_PROJECT, taskId: QUIET_TASK })).toBe(false);
      expect(await page.evaluate(() => window.__watchedTaskCalls.filter((call) => call.method === "tasks.unwatch")))
        .toEqual([{ method: "tasks.unwatch", params: { task_id: QUIET_TASK } }]);
      await page.evaluate(() => window.__settleWatchedTaskUnwatch.reject(new Error("Watch update refused")));
      await rowFor(page, QUIET_TASK).waitFor();
      await page.waitForFunction(() => document.querySelector(".inbox-open-count").textContent === "1");
      expect(await rowAction(row, "unwatch").count()).toBe(1);
      await disposeWatchedTaskInbox(page);
    }, { width, height, hasTouch });
  }, 30_000);

  it(`keeps an unwatched task gone and its count clear after the bridge's serialized reply on ${label}`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      await mountWatchedTaskInbox(page, basePath, { unread: true });
      await groupInboxBy(page, "projects");
      await expandInboxGroup(listProject(page));
      await rowFor(page, QUIET_TASK).waitFor();
      await page.waitForFunction(() => document.querySelector(".inbox-open-count").textContent === "1");
      await adoptWatchedTaskSession(page);
      await pressRowAction(page, rowFor(page, QUIET_TASK), "unwatch", { hasTouch });
      await page.waitForFunction(() => Boolean(window.__settleWatchedTaskUnwatch));
      // A full bridge task omits a watch that is off.
      expect(unwatchFixture.result.task).not.toHaveProperty("watched");
      const reply = { task: { ...unwatchFixture.result.task, id: QUIET_TASK, project_id: WATCH_PROJECT, number: 475,
        title: "Quiet task", updated_at: new Date().toISOString() } };
      await page.evaluate((answer) => window.__settleWatchedTaskUnwatch.resolve(answer), reply);
      await waitForAsync(page, async ({ deviceId, projectId, taskId }) => {
        const record = await window.__layoutModules.tracker.readTasksRecord(deviceId, projectId);
        const held = record.tasks.find((task) => task.id === taskId);
        return held.watched === false && !("__task_watch_intent" in held);
      }, { deviceId: WATCH_DEVICE, projectId: WATCH_PROJECT, taskId: QUIET_TASK });
      const settled = async () => {
        await rowFor(page, ASK_TASK).waitFor();
        expect(await rowFor(page, QUIET_TASK).count()).toBe(0);
        expect(await page.locator(".inbox-open-count").textContent()).toBe("");
        expect(await page.getByText("Couldn't stop watching").count()).toBe(0);
      };
      await settled();
      // Drop the page's own memory of the press: only the cache can answer now.
      await page.evaluate(() => {
        const { inbox } = window.__layoutModules;
        inbox.unmountInboxList();
        inbox.mountInboxList(() => {});
      });
      await settled();
      await captureLayout(page, `watched-task-inbox-unwatched-${label}.png`);
      await disposeWatchedTaskInbox(page);
    }, { width, height, hasTouch });
  }, 30_000);
}

/** Every button of a row lies within it and takes a press at its middle. */
async function rowActionsAreUsable(page, id, viewport) {
  const row = rowFor(page, id);
  await revealActions(page, row, viewport);
  return await actionsAreReachable(row) && row.evaluate(node => {
    const line = node.getBoundingClientRect();
    return [...node.querySelectorAll(".row-action")].every(button => {
      const box = button.getBoundingClientRect();
      return box.top >= line.top && box.bottom <= line.bottom && box.right <= line.right;
    });
  });
}
