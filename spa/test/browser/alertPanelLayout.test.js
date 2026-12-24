// The alerts panel in a real browser (#425): it stands above the composer in a
// task's chat, takes the room of one alert however many are open, and leaves
// the reader's draft, caret and half-written answers alone.
// The rules behind it are in test/alertPanel.test.js.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alertOf } from "../alertsFixture.js";
import { comment, task as wireTask } from "../trackerWireFixture.js";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";

const modules = {
  chat: "src/core/taskChat.js", tracker: "src/core/trackerCache.js", cache: "src/core/alertCache.js",
};
const DEVICE = "alert-device", PROJECT = "proj-1", TASK = "task-alerts";
const STYLES = `html, body { height:100%; margin:0; } #task-chat { height:100vh; }`;
const at = (minute) => new Date(Date.UTC(2026, 11, 23, 9, minute)).toISOString();
const source = { kind: "task", task_id: TASK, number: 425, comment_id: "tc-1" };
const place = { project_id: PROJECT, task_ids: [TASK] };
const LONG = "The migration touches every stored task and cannot be undone once it has run. ".repeat(2).trim();

const choice = alertOf({
  id: "al-choice", source, place, created_at: at(40), selection: "single", text: "Which database should the preview use?",
  options: [{ id: "o1", label: "A copy of production, scrubbed" }, { id: "o2", label: "An empty one" }],
});
const several = alertOf({
  id: "al-several", source, place, created_at: at(30), selection: "multi", text: "Which boards should keep the new order?",
  options: [{ id: "o1", label: "Project board" }, { id: "o2", label: "Workspace board" }, { id: "o3", label: "Archive" }],
});
const update = alertOf({ id: "al-update", kind: "update", source, place, created_at: at(50), text: "The preview deploy succeeded." });
const owned = alertOf({ id: "al-owned", source, place, created_at: at(20), text: LONG, holder: { kind: "agent", agent_id: "agent-2" } });
const FEW = [choice, several, owned, update];
const MANY = Array.from({ length: 30 }, (_, index) => alertOf({
  id: `al-many-${index}`, source, place, created_at: at(index), text: LONG, selection: "multi",
  options: Array.from({ length: 6 }, (_unused, option) => ({ id: `o${option}`, label: `Option ${option} with a long name to wrap` })),
}));

const timeline = Array.from({ length: 24 }, (_, index) => comment({
  id: `tc-${String(index).padStart(3, "0")}`, task_id: TASK, created_at: at(index), body: `Note ${index}. ${LONG}`,
}));
const task = (over = {}) => wireTask({ id: TASK, project_id: PROJECT, number: 425, title: "Build the alerts panel", status: "in_progress",
  read_through: "tc-023", unread_count: 0, ...over });

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [Object.values(modules)] }); }, 60_000);
afterAll(() => session?.close());

async function open(page, basePath, { alerts = FEW, taskFields = {}, theme = "dark" } = {}) {
  await mountLayout(page, '<div id="task-chat"></div>', { basePath, styles: STYLES });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async ({ DEVICE, PROJECT, TASK, alerts, record, theme }) => {
    document.documentElement.dataset.theme = theme;
    const { chat, tracker, cache } = window.__layoutModules;
    await cache.rememberAlertSupport(DEVICE, { alerts: { v1: true } });
    await cache.writeOpenAlerts(DEVICE, { alerts, revision: 1 });
    await tracker.writeTaskRecord(DEVICE, PROJECT, TASK, record);
    window.__writeAlerts = (next) => cache.writeAlerts(DEVICE, next);
    window.__chat = chat.mountTaskChat(document.querySelector("#task-chat"), {
      deviceId: DEVICE, projectId: PROJECT, projectKey: `${DEVICE}|${PROJECT}`, taskId: TASK,
      callRpc: (method) => (method === "tasks.get" ? new Promise(() => {}) : Promise.resolve({})),
      feed: () => ({ projects: [], workspaces: [], items: [] }), header: "single", backLabel: "Inbox",
    });
  }, { DEVICE, PROJECT, TASK, alerts, record: { task: task(taskFields), timeline }, theme });
  await page.locator(".alert-panel:not([hidden])").waitFor();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

const seen = (page) => page.evaluate(() => {
  const box = (selector) => {
    const element = document.querySelector(selector);
    if (!element?.getClientRects().length) return null;
    const { left, right, top, bottom, width, height } = element.getBoundingClientRect();
    return { left, right, top, bottom, width, height };
  };
  return {
    panel: box(".alert-panel"), scroll: box("[data-task-chat-scroll]"), composer: box("[data-task-composer]"), field: box("[data-task-composer] .composer-glass"),
    send: box("[data-alert-send]"), clear: box("[data-alert-clear]"), sideways: document.documentElement.scrollWidth > innerWidth,
  };
});

const SIZES = [["phone", { width: 390, height: 844 }], ["desktop", { width: 1100, height: 800 }]];

describe.each(SIZES)("on a %s", (name, size) => {
  it("stands above the composer and shows one alert", async () => {
    await session.withPage(async ({ page, basePath }) => {
      await open(page, basePath);
      await captureLayout(page, `alert-panel-${name}.png`);
      const { panel, scroll, composer, field, sideways } = await seen(page);
      expect(panel.top).toBeGreaterThanOrEqual(scroll.bottom - 1);
      expect(panel.bottom).toBeLessThanOrEqual(composer.top + 1);
      // One column: the panel's edges are the composer field's.
      expect(Math.abs(panel.left - field.left)).toBeLessThan(1);
      expect(Math.abs(panel.right - field.right)).toBeLessThan(1);
      expect(sideways).toBe(false);
      expect(await page.locator("[data-alert-position]").innerText()).toBe("1 of 4");
      expect(await page.locator("[data-alert-text]").innerText()).toBe(choice.text);
    }, size);
  }, 60_000);

  it("leaves the conversation most of the pane when thirty are open", async () => {
    await session.withPage(async ({ page, basePath }) => {
      await open(page, basePath, { alerts: MANY });
      await captureLayout(page, `alert-panel-many-${name}.png`);
      const { panel, scroll, send, clear } = await seen(page);
      expect(panel.height).toBeLessThanOrEqual(size.height * 0.42 + 1);
      expect(scroll.height).toBeGreaterThan(size.height * 0.3);
      // The presses stay in reach; only the words scroll.
      expect(send.bottom).toBeLessThanOrEqual(panel.bottom);
      expect(clear.bottom).toBeLessThanOrEqual(panel.bottom);
    }, size);
  }, 60_000);

  it("keeps the message draft, the caret and half-written answers while moving between alerts", async () => {
    await session.withPage(async ({ page, basePath }) => {
      await open(page, basePath);
      const reply = page.locator("[data-task-composer] textarea");
      await reply.fill("A reply in progress");
      await page.getByRole("radio", { name: "An empty one" }).click();
      await page.getByRole("button", { name: "Next alert" }).click();
      expect(await reply.evaluate((field) => document.activeElement === field)).toBe(true);
      await page.getByRole("checkbox", { name: "Workspace board" }).click();
      await page.locator("[data-alert-words]").fill("Only for a week");
      await page.getByRole("button", { name: "Previous alert" }).click();
      expect(await page.getByRole("radio", { name: "An empty one" }).isChecked()).toBe(true);
      await page.getByRole("button", { name: "Next alert" }).click();
      expect(await page.getByRole("checkbox", { name: "Workspace board" }).isChecked()).toBe(true);
      expect(await page.locator("[data-alert-words]").inputValue()).toBe("Only for a week");
      await captureLayout(page, `alert-panel-answer-${name}.png`);
      expect(await reply.inputValue()).toBe("A reply in progress");
    }, size);
  }, 60_000);

  it("does not move the reader or take the caret when an alert arrives", async () => {
    await session.withPage(async ({ page, basePath }) => {
      await open(page, basePath, { alerts: [update] });
      const scroller = page.locator("[data-task-chat-scroll]");
      const box = await scroller.boundingBox();
      await page.mouse.move(box.x + 20, box.y + 20);
      await page.mouse.wheel(0, -600);
      await page.waitForTimeout(200);
      await page.locator("[data-alert-fold]").click();
      await page.locator("[data-alert-fold]").click();
      await page.locator("[data-task-composer] textarea").focus();
      const before = await scroller.evaluate((element) => element.scrollTop);
      await page.evaluate((next) => window.__writeAlerts([next]), choice);
      await page.locator("[data-alert-position]").filter({ hasText: "of 2" }).waitFor();
      expect(await page.locator("[data-alert-text]").innerText()).toBe(update.text);
      expect(await scroller.evaluate((element) => element.scrollTop)).toBe(before);
      expect(await page.evaluate(() => document.activeElement.matches("[data-task-composer] textarea"))).toBe(true);
    }, size);
  }, 60_000);
});

const THEMES = ["light", "dark"].flatMap((theme) => SIZES.map(([name, size]) => [theme, name, size]));

it.each(THEMES)("fits each kind of alert in %s on a %s", async (theme, name, size) => {
  await session.withPage(async ({ page, basePath }) => {
    await open(page, basePath, { alerts: FEW, theme });
    const fits = async () => {
      const { panel, clear, sideways } = await seen(page);
      expect(sideways).toBe(false);
      expect(clear.bottom).toBeLessThanOrEqual(panel.bottom);
    };
    await page.getByRole("radio", { name: "A copy of production" }).click();
    await fits();
    await captureLayout(page, `alert-kind-single-${name}-${theme}.png`);

    const next = page.getByRole("button", { name: "Next alert" });
    await next.click();
    await page.getByRole("checkbox", { name: "Project board" }).click();
    await page.getByRole("checkbox", { name: "Archive" }).click();
    await page.locator("[data-alert-words]").fill("Keep the archive sorted by date");
    await fits();
    await captureLayout(page, `alert-kind-multi-${name}-${theme}.png`);

    await next.click();
    await next.click();
    expect(await page.locator("[data-alert-title]").innerText()).toBe("Update");
    expect(await page.locator("[data-alert-send]").isVisible()).toBe(false);
    await fits();
    await captureLayout(page, `alert-kind-update-${name}-${theme}.png`);
  }, size);
}, 60_000);

it("stays on a finished task, whose reply box is closed", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await open(page, basePath, { taskFields: { status: "done" }, alerts: [choice] });
    await captureLayout(page, "alert-panel-finished-phone.png");
    expect(await page.locator("[data-alert-send]").isVisible()).toBe(true);
    await page.getByRole("radio", { name: "An empty one" }).click();
    expect(await page.locator("[data-alert-send]").isEnabled()).toBe(true);
  }, { width: 390, height: 844 });
}, 60_000);

it("shows an alert its owner holds, subdued and still answerable", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await open(page, basePath, { alerts: [owned], theme: "light" });
    await captureLayout(page, "alert-panel-owner-phone.png");
    expect(await page.locator("[data-alert-title]").innerText()).toBe("Question · With its owner");
    await page.locator("[data-alert-words]").fill("Go ahead");
    expect(await page.locator("[data-alert-send]").isEnabled()).toBe(true);
  }, { width: 390, height: 844 });
}, 60_000);
