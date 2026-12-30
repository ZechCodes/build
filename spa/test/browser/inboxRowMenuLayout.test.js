// The Inbox row buttons (#343, #639) in Chromium: every action, the Snoozed group and
// Unsnooze, by mouse and keyboard on a desktop and by touch on a phone.
import { expect, it } from "vitest";
import { actionsAreReachable, pressRowAction, revealActions, rowAction } from "./inboxRowPress.mjs";
import { captureLayout, withLayoutPage } from "./layoutHarness.mjs";
import { expandInboxGroup, groupInboxBy, inboxTaskSelector, projectGroup } from "./inboxGrouping.mjs";
import { QUIET_TASK, WATCH_DEVICE, WATCH_PROJECT, disposeWatchedTaskInbox, mountWatchedTaskInbox } from "./watchedTaskInboxSeed.mjs";

const AGENT = "menu-agent";
const PRESETS = ["1 hour", "6 hours", "12 hours", "Tomorrow morning", "Until I unsnooze"];
const group = (page, name) => page.locator(`#inbox-list [data-inbox-group="${name}"]`);
const taskRow = (page) => page.locator(`#inbox-list ${inboxTaskSelector(QUIET_TASK)}`);
const agentRow = (page) => page.locator(`#inbox-list .conversation-row[data-key*='"${AGENT}"']`);
const actionIds = (row) => row.locator("[data-row-action]").evaluateAll((buttons) => buttons.map(({ dataset }) => dataset.rowAction));
const listed = (page) => page.locator(".inbox-row-menu .mi").evaluateAll((rows) => rows.map((row) => row.textContent.trim()));
const item = (page, name) => page.locator(".inbox-row-menu .mi").filter({ hasText: name });

/** One workspace agent beside the seeded tasks, on a device that serves the
 *  whole menu and answers each verb as the bridge does. */
async function seedMenus(page) {
  await page.evaluate(async ({ deviceId, projectId, agentId }) => {
    const { cache, contexts, tracker } = window.__layoutModules;
    const address = (kind, entityId = "") => ({ deviceId, entityId, kind });
    const projectKey = `${deviceId}/${projectId}`;
    const agent = { id: agentId, name: "Release notes", provider: "codex", watched: true, working: false, unread_count: 3,
      last_message_at: new Date(Date.now() - 60_000).toISOString() };
    await cache.writeCached(address("device-method-support"), { methods: ["inbox.snooze", "inbox.completeChat"] });
    await cache.writeCached(address("workspace-lock-support"), { setLocked: true });
    await cache.writeCached(address("workspaces"), [{ id: "menu-workspace", workspace_id: "menu-workspace", name: "Release notes checkout",
      project_id: projectId, projectKey, deviceId, entity_id: "menu-run", run_id: "menu-run", path: "/menu", managed: true, locked: false }]);
    await cache.writeCached(address("row", "menu-run"), { kind: "branch", entity_id: "menu-run", run_id: "menu-run",
      project_id: projectId, projectKey, agents: [agent] });
    window.__menuCalls = [];
    const tasks = async (task_id) => (await tracker.readTasksRecord(deviceId, projectId)).tasks.find(({ id }) => id === task_id);
    const answers = {
      "tasks.snooze": async ({ task_id, until }) => ({ task: { ...await tasks(task_id), snooze: { until } } }),
      "tasks.unsnooze": async ({ task_id }) => {
        const { snooze: _lifted, ...task } = await tasks(task_id);
        return { task };
      },
      "conversation.snooze": async ({ agent_id, until }) => ({ agent_id, snooze: { until } }),
      "conversation.unsnooze": async ({ agent_id }) => ({ agent_id }),
    };
    const call = (method, params) => {
      window.__menuCalls.push({ method, params });
      return answers[method] ? answers[method](params) : new Promise(() => {});
    };
    contexts.adoptDeviceSession({ deviceId, call, close() {}, peer() {}, onCarrier() {}, onPush() {} });
  }, { deviceId: WATCH_DEVICE, projectId: WATCH_PROJECT, agentId: AGENT });
}

const calls = (page, method) => page.evaluate((name) => window.__menuCalls.filter((one) => one.method === name).map(({ params }) => params), method);
const openCount = (page) => page.locator(".inbox-open-count").textContent();

/** Every row of the open menu can be reached inside the viewport. */
async function expectMenuFits(page, { hasTouch }) {
  const box = await page.locator(".inbox-row-menu").evaluate((menu) => {
    const rect = menu.getBoundingClientRect();
    return { top: rect.top, left: rect.left, right: innerWidth - rect.right, bottom: innerHeight - rect.bottom,
      scrolls: menu.scrollHeight <= menu.clientHeight + 1 || getComputedStyle(menu).overflowY === "auto",
      heights: [...menu.querySelectorAll(".mi")].map((row) => row.getBoundingClientRect().height) };
  });
  for (const edge of ["top", "left", "right", "bottom"]) expect(box[edge], edge).toBeGreaterThanOrEqual(0);
  expect(box.scrolls).toBe(true);
  if (hasTouch) expect(Math.min(...box.heights)).toBeGreaterThanOrEqual(44);
}

/** With its groups shut the list still scrolls every row clear of the headings. */
async function expectRowsReachable(page, viewport) {
  const rows = page.locator("#inbox-list .conversation-row");
  for (let index = 0; index < await rows.count(); index += 1) {
    const row = rows.nth(index);
    if (!await row.isVisible()) continue;
    await row.evaluate((element) => element.scrollIntoView({ block: "nearest" }));
    await revealActions(page, row, viewport);
    expect(await actionsAreReachable(row), `row ${index}`).toBe(true);
  }
}

/** The list hangs from its button: its right edge lines up unless the window's edge is in the way. */
const listGap = (page) => page.evaluate(() => {
  const menu = document.querySelector(".inbox-row-menu").getBoundingClientRect();
  const trigger = document.querySelector('[data-row-action][aria-expanded="true"]').getBoundingClientRect();
  // The desktop trigger now sits close enough to the left edge that the
  // popup's 8px viewport margin can take precedence over right alignment.
  return Math.abs(menu.left - Math.max(8, trigger.right - menu.width));
});

async function expectSnoozed(page, row, label) {
  await group(page, "snoozed").waitFor();
  await expandInboxGroup(group(page, "snoozed"));
  await row.and(group(page, "snoozed").locator(".conversation-row")).waitFor();
  expect(await row.locator(".conversation-count").count()).toBe(0);
  expect(await row.textContent()).toContain(label);
}

for (const { label, width, height, hasTouch } of [
  { label: "desktop", width: 1280, height: 720, hasTouch: false },
  { label: "phone", width: 390, height: 760, hasTouch: true },
  { label: "short-phone", width: 667, height: 320, hasTouch: true },
]) {
  it(`offers, snoozes and unsnoozes tasks and agents on ${label}`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      const press = (control) => hasTouch ? control.tap() : control.click();
      const pressAction = (row, id) => pressRowAction(page, row, id, { hasTouch });
      await mountWatchedTaskInbox(page, basePath, { unread: true });
      await seedMenus(page);
      await agentRow(page).waitFor();
      await page.waitForFunction(() => document.querySelector(".inbox-open-count").textContent === "4");

      await expectRowsReachable(page, { hasTouch });
      expect(await actionIds(taskRow(page))).toEqual(["unwatch", "snooze", "done", "close"]);
      await pressAction(taskRow(page), "snooze");
      expect((await listed(page)).map((text, index) => text.includes(PRESETS[index]))).toEqual(PRESETS.map(() => true));
      await expectMenuFits(page, { hasTouch });
      expect(await listGap(page)).toBeCloseTo(0, 0);
      await captureLayout(page, `inbox-menu-task-${label}.png`);
      await press(item(page, "Until I unsnooze"));
      await expectSnoozed(page, taskRow(page), "Snoozed until you unsnooze");
      expect(await calls(page, "tasks.snooze")).toEqual([{ task_id: QUIET_TASK, until: null }]);
      await page.waitForFunction(() => document.querySelector(".inbox-open-count").textContent === "3");

      expect(await actionIds(agentRow(page))).toEqual(["unwatch", "snooze", "done"]);
      await pressAction(agentRow(page), "snooze");
      await expectMenuFits(page, { hasTouch });
      await captureLayout(page, `inbox-menu-agent-${label}.png`);
      await press(item(page, "Tomorrow morning"));
      await expectSnoozed(page, agentRow(page), "Snoozed until");
      const [{ until }] = await calls(page, "conversation.snooze");
      expect(await page.evaluate((end) => [new Date(end).getHours(), new Date(end).getMinutes()], until)).toEqual([9, 0]);
      await page.waitForFunction(() => document.querySelector(".inbox-open-count").textContent === "");
      await captureLayout(page, `inbox-snoozed-group-${label}.png`);
      await expectRowsReachable(page, { hasTouch });

      expect(await actionIds(taskRow(page))).toEqual(["unwatch", "unsnooze", "done", "close"]);
      await pressAction(taskRow(page), "unsnooze");
      expect(await page.locator(".inbox-row-menu").count()).toBe(0);
      await group(page, "unread").locator(inboxTaskSelector(QUIET_TASK)).waitFor();
      await page.waitForFunction(() => document.querySelector(".inbox-open-count").textContent === "1");
      await disposeWatchedTaskInbox(page);
    }, { width, height, hasTouch });
  }, 60_000);
}

it("runs a list from the keyboard and gives the focus back", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountWatchedTaskInbox(page, basePath, { unread: true });
    await seedMenus(page);
    await agentRow(page).waitFor();
    const focused = () => page.evaluate(() => document.activeElement.dataset.action);
    const snooze = rowAction(taskRow(page), "snooze");
    await snooze.focus();
    await page.keyboard.press("ArrowDown");
    expect(await focused()).toBe("snooze:hour");
    await page.keyboard.press("End");
    expect(await focused()).toBe("snooze:indefinite");
    await page.keyboard.press("Escape");
    expect(await page.locator(".inbox-row-menu").count()).toBe(0);
    expect(await snooze.evaluate((button) => document.activeElement === button)).toBe(true);
    await page.keyboard.press("Enter");
    expect(await focused()).toBe("snooze:hour");
    await page.keyboard.press("Enter");
    await expectSnoozed(page, taskRow(page), "Snoozed until");
    expect(await calls(page, "tasks.snooze")).toHaveLength(1);
    await disposeWatchedTaskInbox(page);
  }, { width: 1280, height: 720 });
}, 60_000);

/** Snooze a cached task as a device's push would, `ms` from now. */
const snoozeCachedTask = (page, taskId, ms) => page.evaluate(async ({ deviceId, projectId, taskId, ms }) => {
  const { tracker } = window.__layoutModules;
  const { tasks } = await tracker.readTasksRecord(deviceId, projectId);
  const until = new Date(Date.now() + ms).toISOString();
  await tracker.writeTasksRecord(deviceId, projectId, tracker.tasksRecord(
    tasks.map((task) => (task.id === taskId ? { ...task, snooze: { until } } : task)), []));
}, { deviceId: WATCH_DEVICE, projectId: WATCH_PROJECT, taskId, ms });

it("a snooze ends on an open page without a reload", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountWatchedTaskInbox(page, basePath, { unread: true });
    await seedMenus(page);
    await snoozeCachedTask(page, QUIET_TASK, 2500);
    await group(page, "snoozed").waitFor();
    await page.waitForFunction(() => document.querySelector(".inbox-open-count").textContent === "3");
    await group(page, "unread").locator(inboxTaskSelector(QUIET_TASK)).waitFor({ timeout: 10_000 });
    expect(await openCount(page)).toBe("4");
    expect(await group(page, "snoozed").isHidden()).toBe(true);
    expect(await page.evaluate(() => window.__menuCalls.filter(({ method }) => method.includes("snooze")))).toEqual([]);
    await disposeWatchedTaskInbox(page);
  }, { width: 1280, height: 720 });
}, 60_000);

for (const { label, width, height, hasTouch } of [
  { label: "desktop", width: 1280, height: 720, hasTouch: false },
  { label: "phone", width: 390, height: 760, hasTouch: true },
]) {
  it(`hides snoozed rows and their count from project groups until the snooze ends on ${label}`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      const press = (control) => hasTouch ? control.tap() : control.click();
      const project = projectGroup(page, `${WATCH_DEVICE}/${WATCH_PROJECT}`);
      const heading = project.locator(".conversation-heading");
      const count = () => project.locator(".conversation-row").count();
      const snoozeFromMenu = async (row, preset) => {
        await pressRowAction(page, row, "snooze", { hasTouch });
        await press(item(page, preset));
        await row.waitFor({ state: "detached" });
      };
      await mountWatchedTaskInbox(page, basePath, { unread: true });
      await seedMenus(page);
      await groupInboxBy(page, "projects");
      await agentRow(page).waitFor();
      const all = await count();
      await captureLayout(page, `inbox-project-before-snooze-${label}.png`);

      await snoozeFromMenu(taskRow(page), "Until I unsnooze");
      await expect.poll(count).toBe(all - 1);
      expect(await heading.evaluate((button) => document.activeElement === button)).toBe(true);
      await snoozeFromMenu(agentRow(page), "Tomorrow morning");
      await expect.poll(count).toBe(all - 2);
      await captureLayout(page, `inbox-project-snoozed-${label}.png`);

      await groupInboxBy(page, "inbox");
      await expectSnoozed(page, taskRow(page), "Snoozed until you unsnooze");
      await pressRowAction(page, taskRow(page), "unsnooze", { hasTouch });
      await group(page, "unread").locator(inboxTaskSelector(QUIET_TASK)).waitFor();
      await groupInboxBy(page, "projects");
      await taskRow(page).waitFor();
      expect(await count()).toBe(all - 1);

      const verbs = await page.evaluate(() => window.__menuCalls.length);
      await snoozeCachedTask(page, QUIET_TASK, 2500);
      await taskRow(page).waitFor({ state: "detached" });
      await taskRow(page).waitFor({ timeout: 10_000 });
      expect(await count()).toBe(all - 1);
      expect(await page.evaluate(() => window.__menuCalls.length)).toBe(verbs);
      await disposeWatchedTaskInbox(page);
    }, { width, height, hasTouch });
  }, 60_000);
}
