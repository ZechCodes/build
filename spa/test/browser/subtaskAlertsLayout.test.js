// The parent and child use the same cached alert, even with no bridge session.
import { afterAll, beforeAll, expect, it } from "vitest";
import { alertOf } from "../alertsFixture.js";
import { comment, task } from "../trackerWireFixture.js";
import { captureLayout, openLayoutSession } from "./layoutHarness.mjs";
import { mountSidePanel, SIDE_PANEL_DEVICE as deviceId, SIDE_PANEL_PROJECT as projectId, sidePanelModuleGroups } from "./sidePanelSeed.mjs";

const modules = {
  alerts: "src/core/alertCache.js", links: "src/core/alertWanted.js", store: "src/core/alertStore.js",
  tracker: "src/core/trackerCache.js", support: "src/core/taskSubtaskSupport.js",
  host: "src/core/conversationHost.js", conversations: "src/core/inboxConversations.js",
};
let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: sidePanelModuleGroups(modules) }); }, 60_000);
afterAll(() => session?.close());

const common = { project_id: projectId, status: "in_progress", watched: true, level: "messages", unread_count: 0 };
const parent = task({ ...common, id: "release", number: 810, title: "Prepare the release",
  body: "Check the release notes and prepare the preview.", subtasks: { required: 2, required_done: 1 } });
const child = task({ ...common, id: "preview", number: 812, title: "Publish the preview",
  body: "Choose a build for the preview.", links: { parent_task_id: parent.id } });
const sibling = task({ ...child, id: "notes", number: 811, title: "Draft release notes", status: "done" });
const question = alertOf({
  source: { kind: "task", task_id: child.id, number: child.number, comment_id: "build-4" },
  place: { project_id: projectId, task_ids: [child.id, parent.id] }, title: child.title, text: "Which build should we publish?",
});
const update = alertOf({
  source: { kind: "task", task_id: parent.id, number: parent.number, comment_id: "notes-ready" },
  place: { project_id: projectId, task_ids: [parent.id] }, title: parent.title, kind: "update", text: "Release notes are ready.",
});
const author = { kind: "agent", agent_id: "coordinator" };
const history = Array.from({ length: 24 }, (_, index) => {
  const id = `build-${index}`;
  return comment({ id, task_id: child.id, author, created_at: new Date(Date.UTC(2026, 11, 23, 9, index)).toISOString(),
    ...(id === question.source.comment_id ? { body: question.text, alert: question } : { body: `Preview build ${index} passed the checks.` }) });
});
const records = [
  { task: parent, timeline: [comment({ id: update.source.comment_id, task_id: parent.id, author, body: update.text, alert: update })] },
  { task: child, timeline: history }, { task: sibling, timeline: [] },
];

async function openParent(page, basePath, theme, chat, tasks = records) {
  page.setDefaultTimeout(5000);
  await mountSidePanel(page, basePath, { motion: "reduce", modules });
  await page.evaluate(async ({ deviceId, projectId, records, alerts, theme, chat }) => {
    document.documentElement.dataset.theme = theme;
    const { tracker, support, store, links, host, conversations, app, alerts: cache } = window.__layoutModules;
    links.installAlertLinks();
    await support.rememberSubtaskSupport(deviceId, { tasks: { subtasks: true, listSubtasks: true } });
    await tracker.writeTasksRecord(deviceId, projectId, tracker.tasksRecord(records.map(({ task }) => task), []));
    for (const record of records) await tracker.writeTaskRecord(deviceId, projectId, record.task.id, record);
    await cache.rememberAlertSupport(deviceId, { alerts: { v1: true, snooze: true } });
    await cache.writeOpenAlerts(deviceId, { alerts, revision: alerts.at(-1).revision });
    await store.loadAlerts([deviceId]);
    const taskId = records[0].task.id;
    if (!chat) return app.go({ name: "trackerTask", deviceId, projectId, taskId });
    const row = { kind: conversations.TASK_ROW, deviceId, projectId, taskId, projectKey: `${deviceId}/${projectId}` };
    host.openConversation({ ...row, key: conversations.taskConversationKey(row) });
  }, { deviceId, projectId, records: tasks, alerts: [question, update], theme, chat });
  const root = page.locator(chat ? "#task-chat" : "#task-pane");
  await root.locator("[data-alert-text]").waitFor();
  return root;
}

for (const width of [1440, 390, 320]) for (const theme of ["light", "dark"]) {
  const viewport = { width, height: 844, hasTouch: width < 520 };
  const size = `${width}-${theme}`;

  if (width !== 390) it(`opens an alerting child by keyboard from the folded card at ${size}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const title = "Publish the preview for the desktop and mobile release after checking all supported devices and confirming the release notes with the documentation and support teams";
      const tasks = records.map(record => record.task === child ? { ...record, task: { ...child, title } } : record);
      const root = await openParent(page, basePath, theme, false, tasks);
      const strip = root.locator("[data-subtasks-strip]");
      await strip.locator("[data-subtasks-unread] attention-pill.alert-ask").waitFor();
      await captureLayout(page, `subtask-folded-${size}.png`);
      const row = strip.locator("[data-subtask-row]");
      expect(await row.count()).toBe(1);
      expect(await row.locator(".task-number").innerText()).toBe("#812");
      expect(await row.locator(".task-status").innerText()).toBe("In progress");
      expect(await row.locator("attention-pill.alert-ask").isVisible()).toBe(true);
      expect(await row.locator(".task-subtask-title").getAttribute("title")).toBe(title);
      expect(await row.locator(".task-subtask-title").evaluate(node =>
        node.clientWidth > 0 && node.scrollWidth > node.clientWidth && getComputedStyle(node).textOverflow === "ellipsis")).toBe(true);
      expect(await row.locator(".task-subtask-title").evaluate(node => {
        const box = node.getBoundingClientRect();
        return document.elementFromPoint(box.left + 5, box.top + 5) === node;
      })).toBe(true);
      expect(await strip.evaluate(node => node.scrollWidth <= node.clientWidth && node.getBoundingClientRect().right <= innerWidth)).toBe(true);

      await strip.locator("[data-subtasks-show]").press("Enter");
      const sheet = page.getByRole("dialog", { name: "Sub-tasks" });
      await sheet.locator('[data-subtask-row="preview"]').waitFor();
      expect(await page.locator('[data-subtask-row="preview"]:visible').count()).toBe(1);
      await page.keyboard.press("Escape");
      await sheet.waitFor({ state: "detached" });
      await page.keyboard.press("Tab");
      expect(await row.locator(".task-subtask-link").evaluate(node => document.activeElement === node)).toBe(true);
      await page.keyboard.press("Enter");
      await page.waitForURL(url => url.hash.endsWith("/tasks/preview"));
    }, viewport);
  }, 45_000);

  if (width === 390 && theme === "light") it("opens the child from the status end of the folded row", async () => {
    await session.withPage(async ({ page, basePath }) => {
      const root = await openParent(page, basePath, theme, false);
      const row = root.locator("[data-subtasks-strip] [data-subtask-row]");
      const box = await row.boundingBox();
      await row.click({ position: { x: box.width - 5, y: box.height / 2 } });
      await page.waitForURL(url => url.hash.endsWith("/tasks/preview"));
    }, viewport);
  }, 45_000);

  it(`marks only the expanded sub-task row at ${size}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const chat = await openParent(page, basePath, theme, true);
      const pill = chat.locator('[data-floating-panel="subtasks"]');
      await pill.click();
      const rows = chat.locator(".task-relation-link");
      const row = rows.filter({ hasText: child.title });
      await row.waitFor();
      expect(await pill.locator("attention-pill").count()).toBe(0);
      expect(await row.locator("attention-pill.alert-ask").isVisible()).toBe(true);
      expect(await rows.locator("attention-pill:visible").count()).toBe(1);
      await captureLayout(page, `subtask-list-${size}.png`);
      await page.evaluate(async ({ deviceId, question }) => {
        await window.__layoutModules.alerts.writeAlerts(deviceId, [{ ...question, state: "cleared", revision: question.revision + 2 }]);
      }, { deviceId, question });
      await row.locator("attention-pill.alert-ask").waitFor({ state: "hidden" });
      expect(await chat.locator("[data-alert-text]").innerText()).toBe(update.text);
    }, viewport);
  }, 45_000);

  for (const surface of ["chat", "page"]) it(`opens the child's comment in the same ${surface} at ${size}`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const chat = surface === "chat";
      const root = await openParent(page, basePath, theme, chat);
      expect(await root.locator("[data-alert-text]").innerText()).toBe(question.text);
      expect(await root.locator("[data-alert-position]").textContent()).toBe("1 of 2");
      const controls = root.locator("[data-alert-step], [data-alert-send]");
      for (const control of await controls.all()) {
        const bounds = await control.boundingBox();
        expect(bounds.x).toBeGreaterThanOrEqual(0);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
      }
      expect(await root.locator("[data-alert-go]").isVisible()).toBe(false);
      if (!chat) {
        await root.locator("[data-subtasks-unread] attention-pill.alert-ask").waitFor();
        expect(await root.locator("[data-subtask-strip-asks]").isVisible()).toBe(false);
      }
      const link = root.getByRole("link", { name: "On #812", exact: true });
      const href = await link.getAttribute("href");
      expect(href).toContain("/tasks/preview/c/build-4");
      const box = await link.boundingBox();
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      await captureLayout(page, `subtask-${surface}-${size}.png`);
      if (!chat && width === 390 && theme === "light") {
        await root.locator("[data-subtasks-show]").click();
        const row = page.getByRole("dialog", { name: "Sub-tasks" }).locator('[data-subtask-row="preview"]');
        await row.locator("attention-pill.alert-ask").waitFor();
        expect(await row.innerText()).toContain(question.text);
        await page.locator("[data-subtasks-close]").click();
      }
      await link.click();
      const target = root.locator('.task-comment-target[id$="-build-4"]');
      await target.waitFor();
      expect(await page.evaluate(() => location.hash)).toBe(chat ? "#/inbox" : href);
      await root.locator("[data-alert-go]").waitFor();
      expect(await root.locator("[data-alert-text]").innerText()).toBe(question.text);
      // A late opening scroll must not pull the reader back to the newest comment.
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const landed = await target.boundingBox();
      expect(landed.y).toBeGreaterThanOrEqual(0);
      expect(landed.y + landed.height).toBeLessThanOrEqual((await root.locator(".alert-panel").boundingBox()).y);
    }, viewport);
  }, 45_000);
}
