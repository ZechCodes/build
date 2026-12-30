// The alerts panel in a real browser (#425): it stands above the composer in a
// task's chat, takes the room of one alert however many are open, and leaves
// the reader's draft, caret and half-written answers alone.
// The rules behind it are in test/alertPanel.test.js and test/alertUnsent.test.js.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alertOf } from "../alertsFixture.js";
import { comment, event, task as wireTask } from "../trackerWireFixture.js";
import { inboxTaskSelector } from "./inboxGrouping.mjs";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";
import { longChatModules, mountLongChat } from "./longChatSeed.mjs";
import { inboxChatRow, mountSidePanel, SIDE_PANEL_AGENTS, SIDE_PANEL_DEVICE, SIDE_PANEL_PROJECT, sidePanelModuleGroups } from "./sidePanelSeed.mjs";

const modules = {
  chat: "src/core/taskChat.js", tracker: "src/core/trackerCache.js", cache: "src/core/alertCache.js",
  contexts: "src/core/deviceContexts.js",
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
const wordy = alertOf({ id: "al-wordy", source, place, created_at: at(20), text: LONG });
const FEW = [choice, several, wordy, update];
const MANY = Array.from({ length: 30 }, (_, index) => alertOf({
  id: `al-many-${index}`, source, place, created_at: at(index), text: LONG, selection: "multi",
  options: Array.from({ length: 6 }, (_unused, option) => ({ id: `o${option}`, label: `Option ${option} with a long name to wrap` })),
}));

const timeline = Array.from({ length: 24 }, (_, index) => comment({
  id: `tc-${String(index).padStart(3, "0")}`, task_id: TASK, created_at: at(index), body: `Note ${index}. ${LONG}`,
}));
const task = (over = {}) => wireTask({ id: TASK, project_id: PROJECT, number: 425, title: "Build the alerts panel", status: "in_progress",
  read_through: "tc-023", unread_count: 0, ...over });

const inboxModules = { tracker: modules.tracker, alerts: modules.cache };
let session;
beforeAll(async () => {
  const groups = [Object.values(modules), Object.values(longChatModules), ...sidePanelModuleGroups(inboxModules)];
  session = await openLayoutSession({ moduleGroups: groups });
}, 60_000);
afterAll(() => session?.close());

async function open(page, basePath, { alerts = FEW, taskFields = {}, theme = "dark", rows = timeline, snooze = false } = {}) {
  await mountLayout(page, '<div id="task-chat"></div>', { basePath, styles: STYLES });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async ({ DEVICE, PROJECT, TASK, alerts, record, theme, snooze }) => {
    document.documentElement.dataset.theme = theme;
    const { chat, tracker, cache } = window.__layoutModules;
    await cache.rememberAlertSupport(DEVICE, { alerts: { v1: true, snooze } });
    await cache.writeOpenAlerts(DEVICE, { alerts, revision: 1 });
    await tracker.writeTaskRecord(DEVICE, PROJECT, TASK, record);
    window.__writeAlerts = (next) => cache.writeAlerts(DEVICE, next);
    window.__chat = chat.mountTaskChat(document.querySelector("#task-chat"), {
      deviceId: DEVICE, projectId: PROJECT, projectKey: `${DEVICE}|${PROJECT}`, taskId: TASK,
      callRpc: (method) => (method === "tasks.get" ? new Promise(() => {}) : Promise.resolve({})),
      feed: () => ({ projects: [], workspaces: [], items: [] }), header: "single", backLabel: "Inbox",
    });
  }, { DEVICE, PROJECT, TASK, alerts, record: { task: task(taskFields), timeline: rows }, theme, snooze });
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

// Read the first visible panel before Chromium paints it. Waiting for the
// pill alone would also pass if an expanded card flashed before folding.
function observeOpening(selector) {
  const observer = new MutationObserver(() => {
    const panel = document.querySelector(`${selector} .alert-panel:not([hidden])`);
    if (!panel?.getClientRects().length || panel.closest("[inert]")) return;
    observer.disconnect();
    window.__opening = {
      folded: panel.classList.contains("is-folded"),
      animations: panel.getAnimations({ subtree: true }).length,
    };
  });
  window.__opening = null;
  observer.observe(document.querySelector("#conversation-host"), { subtree: true, attributes: true, childList: true });
}

it.each(SIZES)("starts folded each time a snoozed question opens in agent and task chats on %s", async (name, size) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await mountSidePanel(page, basePath, { modules: inboxModules });
    const record = task({ project_id: SIDE_PANEL_PROJECT, watched: true, level: "messages" });
    // This question was raised on the task and also appears on its agent.
    const alert = { ...choice, place: { project_id: SIDE_PANEL_PROJECT, agent_id: SIDE_PANEL_AGENTS[0] }, snooze: { until: null } };
    await page.evaluate(async ({ deviceId, record, alert }) => {
      const { alerts, tracker, layout } = window.__layoutModules;
      await alerts.rememberAlertSupport(deviceId, { alerts: { v1: true, snooze: true } });
      await alerts.writeOpenAlerts(deviceId, { alerts: [alert], revision: alert.revision });
      await tracker.writeTaskRecord(deviceId, record.project_id, record.id, tracker.taskRecord(record, []));
      await tracker.writeTasksRecord(deviceId, record.project_id, tracker.tasksRecord([record], []));
      layout.revealFace("list", { still: true });
    }, { deviceId: SIDE_PANEL_DEVICE, record, alert });
    const agentChat = [await inboxChatRow(page), "#agent-rail"];
    const taskChat = [page.locator(`#inbox-list ${inboxTaskSelector(TASK)} button[data-conversation-key]`), "#task-chat"];
    const folded = page.locator('#inbox-list [data-inbox-group] > button[aria-expanded="false"]');
    while (!(await taskChat[0].count()) && await folded.count()) await folded.first().click();
    for (const [row, selector] of [agentChat, agentChat, taskChat, taskChat, agentChat]) {
      await page.evaluate(observeOpening, selector);
      await row.locator(".conversation-name").click();
      const panel = page.locator(`${selector} .alert-panel`);
      await panel.waitFor();
      expect(await page.evaluate(() => window.__opening)).toEqual({ folded: true, animations: 0 });
      const pill = panel.getByRole("button", { name: "Show alerts: 1 snoozed question" });
      await pill.click({ trial: true });
      await captureLayout(page, `snoozed-${selector.slice(1)}-${name}.png`);
      await pill.click();
      await panel.getByRole("button", { name: "Send answer" }).waitFor();
      expect(await panel.locator("[data-alert-text]").innerText()).toBe(choice.text);
      await page.getByRole("button", { name: /^Back to Inbox/ }).click();
    }
    // Reload with the same IndexedDB records and no live bridge.
    await page.reload();
    const hash = `#/device/${SIDE_PANEL_DEVICE}/project/${SIDE_PANEL_PROJECT}?agent=${SIDE_PANEL_AGENTS[0]}`;
    await mountSidePanel(page, basePath, { modules: inboxModules, hash });
    await page.locator("#agent-rail").getByRole("button", { name: "Show alerts: 1 snoozed question" }).waitFor();
  }, size);
}, 60_000);

function luminance(rgb) {
  const weights = [0.2126, 0.7152, 0.0722];
  return rgb.match(/\d+/g).slice(0, 3).map(Number).reduce((sum, byte, index) => {
    const value = byte / 255;
    return sum + weights[index] * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  }, 0);
}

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

  it.each(["light", "dark"])("greys the alert, its comment mark and folded count in %s", async (theme) => {
    await session.withPage(async ({ page, basePath }) => {
      const row = comment({ id: source.comment_id, task_id: TASK, alert: choice, body: "The database needs a decision." });
      await open(page, basePath, { alerts: [choice], rows: [row], theme, snooze: true });
      const picker = page.getByRole("button", { name: "Snooze", exact: true });
      await picker.focus();
      await page.keyboard.press("ArrowDown");
      expect(await page.evaluate(() => document.activeElement.textContent)).toBe("1 hour");
      await page.keyboard.press("End");
      expect(await page.evaluate(() => document.activeElement.textContent)).toBe("Until I unsnooze");
      await page.keyboard.press("Escape");
      const mark = page.locator("[data-alert-message-mark] .alert-mark");
      const painted = (locator) => locator.evaluate((element) => getComputedStyle(element).backgroundColor);
      const active = await painted(mark);
      await page.evaluate((alert) => window.__writeAlerts([alert]), { ...choice, revision: choice.revision + 1, snooze: { until: null } });
      await page.getByRole("button", { name: "Show alerts: 1 snoozed question" }).press("Enter");
      await page.getByText("Question · Snoozed", { exact: true }).waitFor();
      const grey = await painted(mark);
      expect(grey).not.toBe(active);
      const ink = await mark.evaluate((element) => getComputedStyle(element).color);
      const [dark, light] = [luminance(ink), luminance(grey)].sort((left, right) => left - right);
      expect((light + 0.05) / (dark + 0.05)).toBeGreaterThanOrEqual(4.5);
      expect(await painted(page.locator("[data-alert-mark]"))).toBe(grey);
      expect(await page.getByRole("button", { name: "Unsnooze alert" }).isVisible()).toBe(true);
      expect(await page.getByRole("button", { name: "Send answer" }).isVisible()).toBe(true);
      expect(await page.getByRole("button", { name: "Clear", exact: true }).isVisible()).toBe(true);
      await page.getByRole("button", { name: "Collapse question" }).click();
      await page.getByRole("button", { name: "Show alerts: 1 snoozed question" }).waitFor();
      expect(await painted(page.locator("[data-alert-count]"))).toBe(grey);
      expect((await seen(page)).sideways).toBe(false);
    }, size);
  }, 60_000);

  it("labels an alert and a task snoozed at the same time", async () => {
    await session.withPage(async ({ page, basePath }) => {
      const snooze = { until: null };
      await open(page, basePath, { alerts: [{ ...choice, snooze }], taskFields: { snooze }, snooze: true });
      expect(await page.locator("[data-alert-fold]").getAttribute("aria-expanded")).toBe("false");
      await page.getByRole("button", { name: "Show alerts: 1 snoozed question" }).click();
      await page.getByRole("button", { name: "Unsnooze task" }).waitFor();
      expect(await page.locator("[data-alert-snooze-status]").innerText()).toContain("Entire task");
      expect(await page.getByRole("button", { name: "Unsnooze alert" }).isVisible()).toBe(true);
      expect(await page.getByRole("button", { name: "Snooze", exact: true }).isVisible()).toBe(false);
    }, size);
  }, 60_000);

  it.each(["light", "dark"])("shows what the agents that passed it up added, under the question, in %s", async (theme) => {
    await session.withPage(async ({ page, basePath }) => {
      const surfaced = [{ agent_id: "agent-2", name: "Release lead", note: "Friday's release waits for this. The preview is rebuilt each night.", at: at(41) }];
      await open(page, basePath, { alerts: [{ ...choice, surfaced }], theme });
      await captureLayout(page, `alert-passed-up-panel-${name}-${theme}.png`);
      const boxes = await Promise.all(["text", "notes", "options"].map((part) => page.locator(`[data-alert-${part}]`).boundingBox()));
      expect(await page.locator("[data-alert-notes]").innerText()).toBe(`Note from Release lead: ${surfaced[0].note}`);
      expect(boxes[1].y).toBeGreaterThanOrEqual(boxes[0].y + boxes[0].height);
      expect(boxes[2].y).toBeGreaterThanOrEqual(boxes[1].y + boxes[1].height);
      expect((await seen(page)).sideways).toBe(false);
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
      await page.locator("[data-alert-custom]").click();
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

it.each(["light", "dark"])("keeps both desktop snooze actions text-only on hover in %s", async (theme) => {
  await session.withPage(async ({ page, basePath }) => {
    await open(page, basePath, { alerts: [choice], theme, snooze: true });
    const button = page.locator("[data-alert-snooze]");
    const appearance = () => button.evaluate((element) => {
      const style = getComputedStyle(element);
      return { color: style.color, fill: style.backgroundColor, shadow: style.boxShadow };
    });
    for (const label of ["Snooze", "Unsnooze"]) {
      if (label === "Unsnooze") {
        await page.evaluate((alert) => window.__writeAlerts([alert]), { ...choice, revision: choice.revision + 1, snooze: { until: null } });
        await page.getByRole("button", { name: "Show alerts: 1 snoozed question" }).click();
        await page.getByRole("button", { name: "Unsnooze alert" }).waitFor();
      }
      const rest = await appearance();
      await button.hover();
      const hover = await appearance();
      expect(hover.color).not.toBe(rest.color);
      expect(hover.fill).toBe("rgba(0, 0, 0, 0)");
      expect(hover.shadow).toBe("none");
      await page.mouse.move(0, 0);
      await page.locator("[data-alert-clear]").focus();
      await page.keyboard.press("Shift+Tab");
      expect(await button.evaluate((el) => el.matches(":focus-visible") && getComputedStyle(el).outlineWidth === "2px")).toBe(true);
    }
  }, { width: 1100, height: 800 });
}, 60_000);

it.each([320, 768])("keeps the understated snooze control on the action row at %i px with touch", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await open(page, basePath, { alerts: [choice], snooze: true });
    const action = page.locator("[data-alert-snooze]");
    const clear = page.getByRole("button", { name: "Clear", exact: true });
    const send = page.getByRole("button", { name: "Send answer" });
    const before = await clear.boundingBox();
    expect(await action.evaluate((element) => {
      const style = getComputedStyle(element);
      return [style.borderTopWidth, style.backgroundColor];
    })).toEqual(["0px", "rgba(0, 0, 0, 0)"]);
    const snoozeBox = await action.boundingBox();
    expect(snoozeBox.height).toBeGreaterThanOrEqual(44);
    expect(snoozeBox.y).toBe(before.y);
    expect(snoozeBox.x + snoozeBox.width).toBeLessThanOrEqual(before.x);
    expect((await send.boundingBox()).y).toBe(before.y);
    await action.tap();
    await page.getByRole("menu", { name: "Snooze alert" }).waitFor();
    await page.keyboard.press("Escape");
    await page.evaluate((alert) => window.__writeAlerts([alert]), { ...choice, revision: choice.revision + 1, snooze: { until: null } });
    await page.getByRole("button", { name: "Show alerts: 1 snoozed question" }).tap();
    await page.getByRole("button", { name: "Unsnooze alert" }).waitFor();
    expect(await page.locator("[data-alert-snooze-chevron]").isVisible()).toBe(false);
    expect((await clear.boundingBox()).x).toBe(before.x);
    expect((await seen(page)).sideways).toBe(false);
  }, { width, height: 844, hasTouch: true });
}, 60_000);

/** A device that is connected and holds every answer until `fail` or `lose`. */
const holdAnswers = (page) => page.evaluate((DEVICE) => {
  const held = {};
  window.__layoutModules.contexts.adoptDeviceSession({
    deviceId: DEVICE, close() {}, peer() {}, onCarrier() {}, onPush() {},
    call: (method, { alert_id: id } = {}) => new Promise((resolve, reject) => {
      if (id) held[id] = { resolve, fail: () => reject(new Error(`${method} timed out`)) };
    }),
  });
  window.__held = held;
}, DEVICE);
const fail = (page, ...ids) => page.evaluate((failed) => failed.forEach((id) => window.__held[id].fail()), ids);
const lose = (page, alert, optionId) => page.evaluate(({ alert, optionId }) => window.__held[alert.id].resolve({
  applied: false, alert: { ...alert, revision: alert.revision + 1000, state: "answered", resolution: { by: { kind: "user" }, option_ids: [optionId] } },
}), { alert, optionId });

const showing = (page, alert) => page.locator("[data-alert-text]").filter({ hasText: alert.text }).waitFor();
const unsent = (page) => page.locator("[data-alert-unsent]");
const notice = (page) => page.locator("[data-alert-back]");

const acceptSnoozes = (page, alerts) => page.evaluate(({ DEVICE, alerts }) => {
  const byId = new Map(alerts.map((alert) => [alert.id, alert]));
  window.__layoutModules.contexts.adoptDeviceSession({
    deviceId: DEVICE, close() {}, peer() {}, onCarrier() {}, onPush() {},
    async call(method, { alert_id: id, until } = {}) {
      if (method !== "alerts.snooze" && method !== "alerts.unsnooze") return {};
      const alert = { ...byId.get(id) };
      alert.revision += 10;
      if (method === "alerts.snooze") alert.snooze = { until };
      else delete alert.snooze;
      byId.set(id, alert);
      return { alert };
    },
  });
}, { DEVICE, alerts });

async function snoozeCurrent(page, press) {
  await press(page.getByRole("button", { name: "Snooze", exact: true }));
  await press(page.getByRole("menuitem", { name: "Until I unsnooze" }));
}

it.each(SIZES)("moves to the next active alert and folds after snoozing the last one on %s", async (name, size) => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await open(page, basePath, { alerts: [choice, update], snooze: true });
    await acceptSnoozes(page, [choice, update]);
    const press = (button) => name === "phone" ? button.tap() : button.click();
    await press(page.getByRole("button", { name: "Next alert" }));
    await showing(page, update);
    await snoozeCurrent(page, press);
    await showing(page, choice);

    const fold = page.locator("[data-alert-fold]");
    expect(await fold.getAttribute("aria-expanded")).toBe("true");
    await fold.press("Enter");
    await page.getByRole("button", { name: "Show alerts: 1 question, 1 snoozed" }).waitFor();
    const mixedText = await fold.innerText();
    expect(await fold.getAttribute("aria-expanded")).toBe("false");
    await fold.press("Enter");
    await showing(page, choice);

    const draft = page.locator("[data-alert-words]");
    await page.locator("[data-alert-custom]").click();
    await draft.fill("Use a scrubbed copy for the preview.");
    await snoozeCurrent(page, press);
    await expect.poll(() => fold.getAttribute("aria-expanded")).toBe("false");
    expect(await page.getByRole("button", { name: "Show alerts: 1 snoozed question, 1 snoozed update" }).isVisible()).toBe(true);
    expect(await fold.evaluate((button) => document.activeElement === button)).toBe(true);
    expect(await fold.innerText()).toMatch(/^\?\s*2$/);
    expect(mixedText).toMatch(/^\?\s*1$/);
    expect(await page.locator("[data-alert-count]").evaluate((count) => {
      const probe = document.createElement("span");
      probe.style.backgroundColor = "var(--secondary)";
      count.append(probe);
      const grey = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return getComputedStyle(count).backgroundColor === grey;
    })).toBe(true);

    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Unsnooze alert" }).waitFor();
    await showing(page, choice);
    expect(await draft.inputValue()).toBe("Use a scrubbed copy for the preview.");
    expect(await fold.getAttribute("aria-expanded")).toBe("true");
    const revised = { ...choice, revision: choice.revision + 11, snooze: { until: null }, text: "Please check the updated preview." };
    await page.evaluate((alert) => window.__writeAlerts([alert]), revised);
    await showing(page, revised);
    expect(await fold.getAttribute("aria-expanded")).toBe("true");
    await page.getByRole("button", { name: "Unsnooze alert" }).click();
    await page.getByRole("button", { name: "Snooze", exact: true }).waitFor();
    expect(await fold.getAttribute("aria-expanded")).toBe("true");
  }, { ...size, hasTouch: name === "phone" });
}, 60_000);

async function answerFirst(page) {
  await page.getByRole("radio", { name: "An empty one" }).click();
  await page.getByRole("button", { name: "Send answer" }).click();
  await showing(page, several);
}

async function fitsWith(page, part) {
  const { panel, clear, sideways } = await seen(page);
  const box = await part.boundingBox();
  expect(sideways).toBe(false);
  expect(box.x).toBeGreaterThanOrEqual(panel.left);
  expect(box.x + box.width).toBeLessThanOrEqual(panel.right);
  if (clear) expect(clear.bottom).toBeLessThanOrEqual(panel.bottom);
}

describe.each(SIZES)("an answer that did not go through, on a %s", (name, size) => {
  const opened = (check) => session.withPage(async ({ page, basePath }) => {
    await open(page, basePath);
    await holdAnswers(page);
    await check(page);
  }, size);

  it("comes back with the choice kept when it fails", () => opened(async (page) => {
    await answerFirst(page);
    await fail(page, choice.id);
    await showing(page, choice);
    expect(await unsent(page).innerText()).toBe("Your answer wasn't sent. Try again.");
    expect(await page.getByRole("radio", { name: "An empty one" }).isChecked()).toBe(true);
    expect(await page.locator(".alert-panel").innerText()).not.toContain("alerts.answer");
    await fitsWith(page, unsent(page));
    await captureLayout(page, `alert-unsent-failed-${name}.png`);
  }), 60_000);

  it("comes back with the standing answer when it lost", () => opened(async (page) => {
    await answerFirst(page);
    await lose(page, choice, "o1");
    await showing(page, choice);
    expect(await unsent(page).innerText()).toBe("This was already answered, so yours wasn't sent.");
    await fitsWith(page, unsent(page));
    await captureLayout(page, `alert-unsent-lost-${name}.png`);
  }), 60_000);

  it("leaves a busy reader and their caret, and leads back from the notice", () => opened(async (page) => {
    await answerFirst(page);
    const field = page.locator("[data-alert-words]");
    await page.locator("[data-alert-custom]").click();
    await field.fill("Only for a week");
    await fail(page, choice.id);
    await notice(page).waitFor();
    expect(await page.locator("[data-alert-text]").innerText()).toBe(several.text);
    expect(await field.evaluate((element) => document.activeElement === element)).toBe(true);
    await fitsWith(page, notice(page));
    const { x: noticeLeft, width } = await notice(page).boundingBox();
    expect(noticeLeft + width).toBeLessThanOrEqual((await page.locator("[data-alert-fold]").boundingBox()).x);
    expect(Math.abs(noticeLeft - (await look(page)).text.left)).toBeLessThanOrEqual(1);
    await captureLayout(page, `alert-unsent-busy-${name}.png`);
    await notice(page).click();
    await showing(page, choice);
    expect(await unsent(page).isVisible()).toBe(true);
    expect(await notice(page).isVisible()).toBe(false);
    await page.getByRole("button", { name: "Next alert" }).click();
    expect(await field.inputValue()).toBe("Only for a week");
  }), 60_000);

  it("shows one of several and leads to the next", () => opened(async (page) => {
    await answerFirst(page);
    await page.getByRole("checkbox", { name: "Archive" }).click();
    await page.getByRole("button", { name: "Send answer" }).click();
    await showing(page, wordy);
    await fail(page, choice.id, several.id);
    await notice(page).waitFor();
    expect(await unsent(page).isVisible()).toBe(true);
    await fitsWith(page, notice(page));
    await captureLayout(page, `alert-unsent-several-${name}.png`);
    const first = await page.locator("[data-alert-text]").innerText();
    await notice(page).click();
    expect([first, await page.locator("[data-alert-text]").innerText()].sort()).toEqual([choice.text, several.text].sort());
    expect(await notice(page).isVisible()).toBe(false);
  }), 60_000);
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
    await page.locator("[data-alert-custom]").click();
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

it("leaves out an alert its owner holds until it is the user's", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const held = { ...wordy, holder: { kind: "agent", agent_id: "agent-2" } };
    await open(page, basePath, { alerts: [update, held], theme: "light" });
    expect(await page.locator("[data-alert-title]").innerText()).toBe("Update");
    expect(await page.locator("[data-alert-steps]").isVisible()).toBe(false);
    await page.evaluate((next) => window.__writeAlerts([next]), { ...wordy, revision: held.revision + 1 });
    await page.locator("[data-alert-position]").filter({ hasText: "of 2" }).waitFor();
    await captureLayout(page, "alert-panel-now-yours-phone.png");
  }, { width: 390, height: 844 });
}, 60_000);

// ─── The card's look (#511) ──────────────────────────────────────────────────

const PHONE = { width: 390, height: 844, hasTouch: true, deviceScaleFactor: 2 };
const field = alertOf({ id: "al-field", source, place, created_at: at(45), text: "What should the preview be called?" });
const words = alertOf({ id: "al-words", source, place, created_at: at(46),
  text: "**Zech: a quick check of the Assets page.** Open [the page](https://example.com/assets), press *Copy*, then run `npm test`. Say what you see, step by step." });
const cut = alertOf({ id: "al-cut", source, place, created_at: at(47),
  text: "**Zech: a quick hands-on check of the Assets page.** It's published with all 62 files, and the stored copies match the originals exactly. I can't open the Build app myself, so **the buttons are only tested here".slice(0, 200) });
const pair = [choice, update];
const LOOKS = [["options", [choice]], ["field", [field]], ["update", [update]], ["pair", pair], ["markdown", [words]], ["cut", [cut]], ["wordy", [wordy]]];

/** Where each part of the card starts and ends, and how the card is dressed. */
const look = (page) => page.evaluate(() => {
  const edges = (selector) => {
    const element = document.querySelector(`.alert-panel ${selector}`);
    if (!element?.getClientRects().length) return null;
    const { left, right, top, bottom } = element.getBoundingClientRect();
    return { left, right, top, bottom, middle: (top + bottom) / 2 };
  };
  const panel = document.querySelector(".alert-panel");
  const { backgroundColor, borderTopColor, boxShadow } = getComputedStyle(panel);
  const { left, right, top, bottom } = panel.getBoundingClientRect();
  return {
    panel: { left, right, top, bottom }, dress: { backgroundColor, borderTopColor, boxShadow },
    mark: edges("[data-alert-mark]"),
    source: edges("[data-alert-source]"), next: edges('[data-alert-step="1"]'), go: edges("[data-alert-go]"),
    text: edges("[data-alert-text]"), field: edges("[data-alert-words]"), send: edges("[data-alert-send]"), clear: edges("[data-alert-clear]"),
  };
});

// Mount the agent rail itself. Task chat enforces [hidden] on every descendant.
const agentPlace = { project_id: "mark-project", agent_id: "mark-agent" };
const fromTask = (number) => alertOf({
  source: { ...source, number }, place: { ...agentPlace, task_ids: [TASK] },
  text: "Should the preview keep its own database?",
});

// Count the actual panel resizes even if Chromium finishes before the next
// Playwright command. The card fades separately from the panel's resize.
const watchExpansion = (page) => page.locator(".alert-panel").evaluate((panel) => {
  const resizes = new Set();
  new MutationObserver(() => {
    for (const animation of panel.getAnimations()) resizes.add(animation);
  }).observe(panel, { attributes: true, attributeFilter: ["class"] });
  window.__expansions = () => resizes.size;
});

describe.each(SIZES)("an active arrival on %s", (name, size) => {
  it.each(["agent", "task"])("expands once in %s chat without disturbing the composer or scroll", async (kind) => {
    await session.withPage(async ({ page, basePath }) => {
      page.setDefaultTimeout(5000);
      const agent = kind === "agent";
      const inChat = { source: { kind: "agent", entity_id: "mark-run", agent_id: agentPlace.agent_id }, place: agentPlace };
      const arrival = agent ? { ...choice, ...inChat } : update;
      if (agent) {
        const alerts = [{ ...update, ...inChat, snooze: { until: null } }];
        await mountLongChat(page, basePath, { total: 20, every: 5, alerts });
      } else {
        await open(page, basePath, { alerts: [choice] });
        await page.locator("[data-alert-fold]").click();
      }
      await page.locator(".alert-panel.is-folded:not(.is-changing)").waitFor();
      const reply = page.locator(agent ? "#rail-composer textarea" : "[data-task-composer] textarea");
      const scroll = page.locator(agent ? "#rail-body" : "[data-task-chat-scroll]");
      const draft = "Keep this reply in progress";
      await reply.fill(draft);
      await reply.evaluate((field) => field.setSelectionRange(5, 5));
      if (name === "phone") await page.setViewportSize({ width: size.width, height: 480 });
      // Move off the live edge, as a reader looking back through messages.
      await scroll.dispatchEvent("wheel");
      await scroll.evaluate((el) => { el.scrollTop = 150; });
      const before = await scroll.evaluate((el) => el.scrollTop);
      expect(before).toBe(150);
      await watchExpansion(page);
      await page.evaluate(({ agent, arrival }) => agent
        ? window.__layoutModules.alerts.writeAlerts("mark-device", [arrival])
        : window.__writeAlerts([arrival]), { agent, arrival });
      await showing(page, arrival);
      await page.waitForFunction(() => !document.querySelector(".alert-panel").getAnimations().length);
      expect(await page.evaluate(() => window.__expansions())).toBe(1);
      expect(await scroll.evaluate((el) => el.scrollTop)).toBe(before);
      expect(await reply.evaluate((el) => [el === document.activeElement, el.value, el.selectionStart, el.selectionEnd]))
        .toEqual([true, draft, 5, 5]);
      expect(await reply.evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight)).toBe(true);
      await scroll.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      const last = scroll.locator(agent ? ".thread-items > [data-key]" : "[data-task-chat-transcript] > [data-key]").last();
      await expect.poll(async () => {
        const row = await last.boundingBox();
        return row.y + row.height - (await page.locator(".alert-panel").boundingBox()).y;
      }).toBeLessThanOrEqual(1);
      await captureLayout(page, `alert-arrival-${kind}-${name}.png`);
      if (agent && name === "phone") {
        // At keyboard height the question and answer buttons share a scroller.
        const send = page.locator("[data-alert-send]");
        await send.scrollIntoViewIfNeeded();
        expect(await send.evaluate((button) => {
          const { x, y, width, height } = button.getBoundingClientRect();
          return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        })).toBe(true);
        expect(await reply.evaluate((el) => el === document.activeElement)).toBe(true);
      }
    }, { ...size, hasTouch: name === "phone" });
  }, 60_000);
});

it.each([[320, true], [320, false], [375, true], [390, true]])("fits a snoozed task link beside the mark at %ipx with touch %s", async (width, hasTouch) => {
  await session.withPage(async ({ page, basePath }) => {
    const snooze = { until: new Date(Date.now() + 3_600_000).toISOString() };
    const alerts = [8612, 8613, 8614].map((number, i) => ({ ...fromTask(number), created_at: at(30 - i), snooze }));
    await mountLongChat(page, basePath, { total: 31, every: 5, alerts });
    expect(await page.locator("[data-alert-fold]").getAttribute("aria-expanded")).toBe("false");
    await page.getByRole("button", { name: "Show alerts: 3 snoozed questions" }).click();
    await page.waitForFunction(() => !document.querySelector(".alert-panel").getAnimations().length);
    await page.getByText("On #8612", { exact: true }).waitFor();
    for (const weight of [400, 600]) await page.addStyleTag({ url: `${basePath}node_modules/@fontsource/inter/${weight}.css` });
    await page.evaluate(() => document.fonts.ready);
    const { go, source, mark, clear } = await look(page);
    expect(go).toBeNull();
    expect(await page.locator("[data-alert-position]").innerText()).toBe("1 of 3");
    expect(await page.locator("[data-alert-snooze-status]").filter({ hasText: /^Snoozed until / }).isVisible()).toBe(true);
    expect(source.left).toBeGreaterThanOrEqual(mark.right);
    expect(source.right).toBeLessThanOrEqual(clear.left);
    expect(Math.abs(source.middle - clear.middle)).toBeLessThan(2);
    const { send, panel } = await seen(page);
    expect(send.right).toBeLessThanOrEqual(panel.right);
  }, { width, height: 700, hasTouch });
}, 60_000);

it("shows neither control without a message or comment to visit", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const alert = alertOf({ kind: "update", place: agentPlace, source: { kind: "agent", agent_id: agentPlace.agent_id } });
    await mountLongChat(page, basePath, { total: 31, every: 5, alerts: [alert] });
    await page.locator("[data-alert-title]").waitFor();
    expect(await look(page)).toMatchObject({ source: null, go: null });
  }, PHONE);
}, 60_000);

describe.each(["light", "dark"])("the card's look in %s", (theme) => {
  it.each(LOOKS)("keeps one left and right edge: %s", async (name, alerts) => {
    await session.withPage(async ({ page, basePath }) => {
      await open(page, basePath, { alerts, theme });
      if (name === "field") await page.locator("[data-alert-custom]").click();
      await captureLayout(page, `alert-look-${name}-phone-${theme}.png`);
      const seen = await look(page);
      const left = seen.text.left;
      expect(seen.mark.left).toBeCloseTo(seen.panel.left + 1, 0);
      expect(seen.mark.bottom).toBeCloseTo(seen.panel.bottom - 1, 0);
      expect(await page.locator("[data-alert-title]").evaluate((el) => el.classList.contains("sr-only"))).toBe(true);
      if (seen.field) expect([seen.field.left, seen.field.right].map(Math.round)).toEqual([seen.text.left, seen.text.right].map(Math.round));
      expect((seen.send || seen.clear).right).toBeCloseTo(seen.text.right, 0);
      expect(left - seen.panel.left).toBeCloseTo(seen.panel.right - seen.text.right, 0);
      expect(await page.locator("[data-alert-text]").innerText()).not.toContain("*");
    }, PHONE);
  }, 60_000);

  it("puts the task link beside the corner mark", async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountLongChat(page, basePath, { total: 31, every: 5, alerts: [fromTask(612)] });
      await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
      await page.getByText("On #612", { exact: true }).waitFor();
      await captureLayout(page, `alert-look-source-phone-${theme}.png`);
      const { source, mark, go, clear, next } = await look(page);
      expect(go).toBeNull();
      expect(next).toBeNull();
      expect(Math.abs(source.middle - clear.middle)).toBeLessThan(2);
      expect(source.left).toBeGreaterThanOrEqual(mark.right);
    }, PHONE);
  }, 60_000);

  it("uses the update blue for the panel tint, mark and folded count", async () => {
    await session.withPage(async ({ page, basePath }) => {
      await open(page, basePath, { alerts: [update], theme });
      const colours = (part) => page.locator(`[data-alert-${part}]`).evaluate((element) => {
        const { backgroundColor, color } = getComputedStyle(element);
        return { backgroundColor, color };
      });
      const expected = await page.locator(".alert-panel").evaluate((panel) => {
        const probe = panel.appendChild(document.createElement("i"));
        probe.style.cssText = "background:var(--update); color:var(--on-update); border-color:var(--alert-tone)";
        const { backgroundColor, color, borderTopColor } = getComputedStyle(probe);
        probe.remove();
        return { fill: { backgroundColor, color }, tint: borderTopColor };
      });
      expect(expected.tint).toBe(expected.fill.backgroundColor);
      expect(await colours("mark")).toEqual(expected.fill);
      await page.locator("[data-alert-fold]").click();
      await page.locator(".alert-panel.is-folded").waitFor();
      expect(await colours("count")).toEqual(expected.fill);
    }, PHONE);
  }, 60_000);

  it("stands out from the chat", async () => {
    await session.withPage(async ({ page, basePath }) => {
      await open(page, basePath, { alerts: [choice, update], theme });
      const dresses = {};
      for (const kind of ["ask", "update"]) {
        dresses[kind] = (await look(page)).dress;
        await page.locator('[data-alert-step="1"]').click();
      }
      const line = await page.evaluate(() => {
        const probe = document.body.appendChild(document.createElement("i"));
        probe.style.cssText = "border:1px solid var(--line); background:var(--chat)";
        const { borderTopColor, backgroundColor } = getComputedStyle(probe);
        return { borderTopColor, backgroundColor };
      });
      for (const kind of ["ask", "update"]) {
        expect(dresses[kind].backgroundColor).not.toBe(line.backgroundColor);
        expect(dresses[kind].borderTopColor).not.toBe(line.borderTopColor);
        expect(dresses[kind].boxShadow).not.toBe("none");
      }
      expect(dresses.ask.borderTopColor).not.toBe(dresses.update.borderTopColor);
    }, PHONE);
  }, 60_000);
});

it("looks the same on a desktop", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await open(page, basePath, { alerts: [words, update] });
    await captureLayout(page, "alert-look-markdown-desktop-dark.png");
    const seen = await look(page);
    expect(seen.go.left).toBeGreaterThanOrEqual(seen.mark.right);
    expect(seen.send.right).toBeCloseTo(seen.text.right, 0);
  }, { width: 1100, height: 800 });
}, 60_000);

// ─── To the comment behind the alert (#538) ─────────────────────────────────

const behind = (commentId, fields = {}) => alertOf({ id: `al-${commentId}`, source: { ...source, comment_id: commentId }, place, created_at: at(40),
  text: "Should the preview keep its own database?", ...fields });
const goToComment = (page) => page.getByRole("button", { name: "Go to comment" });

/** The comment's card, marked, from its top and above the alert's card. */
const landedOnComment = (page, id) => page.waitForFunction((wanted) => {
  const row = document.querySelector(`#task-chat [id$="-${wanted}"].task-comment-target`);
  if (!row) return false;
  const box = row.getBoundingClientRect(), list = document.querySelector("[data-task-chat-scroll]").getBoundingClientRect();
  return box.top >= list.top && box.bottom <= document.querySelector(".alert-panel").getBoundingClientRect().top;
}, id, { timeout: 15_000 });

describe.each(SIZES)("the way to its comment, on a %s", (name, size) => {
  it("goes there and leaves the card, its place and the answer alone", async () => {
    await session.withPage(async ({ page, basePath }) => {
      await open(page, basePath, { alerts: [behind("tc-003"), update] });
      await captureLayout(page, `alert-go-card-${name}.png`);
      await page.locator("[data-alert-custom]").click();
      await page.locator("[data-alert-words]").fill("Half an ans");
      await goToComment(page).click();
      await landedOnComment(page, "tc-003");
      await captureLayout(page, `alert-go-landed-${name}.png`);
      expect(await page.locator("[data-alert-position]").innerText()).toBe("1 of 2");
      expect(await page.locator("[data-alert-words]").inputValue()).toBe("Half an ans");
      expect(await page.locator("[data-alert-words]").evaluate((element) => document.activeElement === element)).toBe(true);
    }, size);
  }, 60_000);

  it("says when the comment is not to be found", async () => {
    await session.withPage(async ({ page, basePath }) => {
      await open(page, basePath, { alerts: [behind("tc-missing")] });
      await goToComment(page).click();
      await page.getByText("Could not find that comment").first().waitFor();
    }, size);
  }, 60_000);

  it("keeps the jump and actions together on the bottom row", async () => {
    await session.withPage(async ({ page, basePath }) => {
      await open(page, basePath, { alerts: [behind("tc-003"), update], snooze: true });
      const parts = await page.evaluate(() => ["[data-alert-go]", "[data-alert-snooze]", "[data-alert-clear]", "[data-alert-send]"].map((selector) => {
        const { left, right, top, bottom } = document.querySelector(`.alert-panel ${selector}`).getBoundingClientRect();
        return { left, right, middle: (top + bottom) / 2 };
      }));
      for (const [index, part] of parts.entries()) {
        expect(Math.abs(part.middle - parts[0].middle)).toBeLessThan(2);
        if (index) expect(part.left).toBeGreaterThanOrEqual(parts[index - 1].right - 1);
      }
      expect((await seen(page)).sideways).toBe(false);
      expect(parts.at(-1).right).toBeCloseTo((await look(page)).text.right, 0);
      await captureLayout(page, `alert-go-actions-${name}.png`);
    }, size);
  }, 60_000);
});

const narrow = { width: 320, height: 700, hasTouch: true };

it("folds to one line and expands for an arrival without animating under reduced motion", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await open(page, basePath, { alerts: [update] });
    const fold = page.locator("[data-alert-fold]");
    await fold.focus();
    await page.keyboard.press("Enter");
    const pill = await fold.boundingBox();
    expect(pill.height).toBe(20);
    expect(pill.width).toBeLessThan(50);
    expect((await seen(page)).panel.width).toBeCloseTo(pill.width + 2, 0);
    expect(await page.locator(".alert-panel").evaluate((el) => el.getAnimations({ subtree: true }).length)).toBe(0);
    expect(await fold.innerText()).toMatch(/^!\s*1$/);
    expect(await fold.evaluate((b) => b === document.activeElement)).toBe(true);
    await watchExpansion(page);
    await page.evaluate((next) => window.__writeAlerts(next), [choice, several]);
    await page.waitForFunction(() => document.querySelector("[data-alert-position]").textContent.endsWith("of 3"));
    expect(await fold.getAttribute("aria-expanded")).toBe("true");
    expect(await page.locator("[data-alert-text]").innerText()).toBe(choice.text);
    expect(await page.evaluate(() => window.__expansions())).toBe(0);
  }, narrow);
}, 60_000);

it.each([["desktop", { width: 1100, height: 800 }], ["phone", narrow]])("lands on the exact folded and expanded sizes on %s", async (_, size) => {
  await session.withPage(async ({ page, basePath }) => {
    await open(page, basePath, { alerts: MANY.slice(0, 12) });
    const start = await seen(page);
    for (const folding of [true, false]) {
      const lastFrame = await page.locator("[data-alert-fold]").evaluate((button) => {
        button.click();
        const panel = button.closest(".alert-panel");
        for (const animation of panel.getAnimations({ subtree: true })) animation.finish();
        return panel.getBoundingClientRect().toJSON();
      });
      await page.waitForFunction(() => !document.querySelector(".alert-panel").getAnimations().length);
      const { panel, composer } = await seen(page);
      expect(lastFrame).toMatchObject(panel);
      if (folding) {
        expect(panel.height).toBe(22);
        expect(composer.top - panel.bottom).toBeLessThanOrEqual(4);
        expect(await page.locator(".alert-panel-count").innerText()).toBe("12");
      } else expect(panel).toEqual(start.panel);
    }
  }, size);
}, 60_000);

it("only extends the touch target through free space below the last action", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const actions = [24, 25].map((i) => event({
      id: `te-${i}`, task_id: TASK, at: at(i), actor: { kind: "agent", agent_id: "agent-2" },
      kind: "labelled", payload: { added: [`label-${i}`] },
    }));
    await open(page, basePath, { rows: [...timeline, ...actions] });
    const fold = page.locator("[data-alert-fold]");
    await fold.tap();
    const run = page.locator("[data-task-chat-run]");
    const box = await run.boundingBox();
    const { panel } = await seen(page);
    const x = panel.left + 10;
    await page.touchscreen.tap(x, box.y + box.height - 1);
    expect(await run.getAttribute("aria-expanded")).toBe("true");
    await page.touchscreen.tap(x, panel.top - 12);
    expect(await fold.getAttribute("aria-expanded")).toBe("true");
  }, narrow);
}, 60_000);

it("keeps Show in reach beside the folded pill on a narrow phone", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await open(page, basePath);
    await holdAnswers(page);
    await answerFirst(page);
    await page.locator("[data-alert-custom]").click();
    await page.locator("[data-alert-words]").fill("A draft");
    await fail(page, choice.id);
    await notice(page).waitFor();
    await page.locator("[data-alert-fold]").click();
    await page.waitForFunction(() => document.querySelector(".alert-panel").classList.contains("is-folded"));
    await fitsWith(page, page.locator(".alert-panel-notice-go"));
    const { panel, composer } = await seen(page);
    expect(panel.height).toBe(22);
    const fold = await page.locator("[data-alert-fold]").boundingBox();
    const back = await notice(page).boundingBox();
    expect(back.height).toBe(fold.height);
    // Probe both sides of the seam over the full touch height, including the
    // empty space above the pill. Neither target may run into the composer.
    const hits = await page.evaluate(({ fold, back, composer }) => {
      const at = (x, y) => document.elementFromPoint(x, y)?.closest("button");
      const owns = (selector, x) => {
        const button = document.querySelector(selector);
        return Array.from({ length: 44 }, (_, i) => at(x, composer.top - 1 - i)).every((hit) => hit === button)
          && at(x, composer.top + 1) !== button;
      };
      return [owns("[data-alert-fold]", fold.x - 3), owns("[data-alert-fold]", back.x - 1),
        owns("[data-alert-back]", back.x + 1), owns("[data-alert-back]", back.x + back.width + 3)];
    }, { fold, back, composer });
    expect(hits).toEqual([true, true, true, true]);
    await page.touchscreen.tap(back.x + 10, composer.top - 40);
    await showing(page, choice);
    expect(await unsent(page).isVisible()).toBe(true);
  }, narrow);
}, 60_000);

it("resizes the card and the space it takes together and reverses mid-fold", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await open(page, basePath);
    const start = await seen(page);
    const fold = page.locator("[data-alert-fold]");
    await fold.focus();
    const midway = await fold.evaluate((button) => {
      button.click();
      const panel = button.closest(".alert-panel");
      for (const animation of panel.getAnimations({ subtree: true })) {
        animation.pause();
        animation.currentTime = animation.effect.getTiming().duration * 0.4;
      }
      return panel.getBoundingClientRect().toJSON();
    });
    expect(midway.width).toBeLessThan(start.panel.width);
    expect(midway.width).toBeGreaterThan(100);
    expect(midway.height).toBeGreaterThan(22);
    expect(midway.height).toBeLessThan(start.panel.height);
    const during = await seen(page);
    expect(during.scroll.bottom).toBeCloseTo(midway.top, 0);
    expect(during.composer.top).toBe(start.composer.top);
    expect(during.panel.bottom).toBeGreaterThanOrEqual(start.panel.bottom);
    const reversed = await fold.evaluate((button) => {
      button.click();
      return button.closest(".alert-panel").getBoundingClientRect().toJSON();
    });
    expect(reversed.width).toBeCloseTo(midway.width, 0);
    expect(reversed.height).toBeCloseTo(midway.height, 0);
    await page.waitForFunction(() => !document.querySelector(".alert-panel").getAnimations({ subtree: true }).length);
    expect((await seen(page)).panel).toEqual(start.panel);
    expect(await fold.evaluate((b) => b === document.activeElement)).toBe(true);
  }, narrow);
}, 60_000);

it.each([["mouse", { width: 1100, height: 800 }], ["touch", narrow]])("keeps a composer draft focused through both %s presses", async (pointer, size) => {
  await session.withPage(async ({ page, basePath }) => {
    await open(page, basePath);
    const reply = page.locator("[data-task-composer] textarea");
    const fold = page.locator("[data-alert-fold]");
    const draft = "Before the next release";
    await reply.fill(draft);
    for (const expanded of ["false", "true"]) {
      if (pointer === "touch") await fold.tap();
      else await fold.click();
      await page.waitForFunction(() => !document.querySelector(".alert-panel").getAnimations().length);
      expect(await fold.getAttribute("aria-expanded")).toBe(expanded);
      expect(await reply.evaluate((field) => document.activeElement === field)).toBe(true);
      expect(await reply.inputValue()).toBe(draft);
    }
  }, size);
}, 60_000);

it("overlays Collapse on hover and keyboard focus without moving the text", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await open(page, basePath, { alerts: [wordy] });
    const panel = page.locator(".alert-panel");
    const fold = panel.getByRole("button", { name: "Collapse question" });
    const opacity = () => fold.evaluate((button) => getComputedStyle(button).opacity);
    const text = await page.locator("[data-alert-text]").boundingBox();
    expect(await opacity()).toBe("0");
    await panel.hover();
    expect(await opacity()).toBe("1");
    const button = await fold.boundingBox();
    expect(button.x + button.width).toBeGreaterThanOrEqual(text.x + text.width);
    expect(button.y).toBeLessThan(text.y + 10);
    await page.mouse.move(0, 0);
    await page.locator("[data-alert-clear]").focus();
    expect(await opacity()).toBe("1");
    expect(await page.locator("[data-alert-text]").boundingBox()).toEqual(text);
    await page.locator("[data-alert-custom]").click();
    await fold.click();
    await page.locator(".alert-panel.is-folded").waitFor();
    expect(await page.locator("[data-alert-fold]").evaluate((el) => el === document.activeElement)).toBe(true);
  }, { width: 1100, height: 800 });
}, 60_000);

it.each([false, true])("fits the complete touch row at 320px, from a sub-task %s", async (elsewhere) => {
  await session.withPage(async ({ page, basePath }) => {
    const remote = { ...wordy, place: { ...place, task_ids: ["child", TASK] }, source: { ...source, number: 812, task_id: "child" } };
    await open(page, basePath, { alerts: [elsewhere ? remote : wordy, { ...update, text: "Done." }], snooze: true });
    const fold = page.getByRole("button", { name: "Collapse question" });
    expect(await fold.evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
    const button = await fold.boundingBox();
    const lines = await page.locator("[data-alert-text]").evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el.querySelector("p"));
      return [...range.getClientRects()].map((rect) => rect.toJSON());
    });
    expect(lines[0].y).toBeLessThan(button.y + button.height);
    for (const line of lines.filter((line) => line.y < button.y + button.height)) expect(line.right).toBeLessThanOrEqual(button.x);
    const { panel } = await seen(page);
    const parts = ["mark", elsewhere ? "source" : "go", "snooze", "clear", "send"];
    let right = panel.left;
    for (const name of parts) {
      const box = await page.locator(`[data-alert-${name}]`).boundingBox();
      expect(box.x, name).toBeGreaterThanOrEqual(right);
      expect(box.y, name).toBeGreaterThanOrEqual(panel.bottom - 56);
      right = box.x + box.width;
    }
    expect(right).toBeLessThan(panel.right);
    expect(await page.getByRole("button", { name: "Send answer" }).isVisible()).toBe(true);
    await checkEdges(page, "1 of 2");
    await page.getByRole("button", { name: "Previous alert" }).tap();
    await checkEdges(page, "2 of 2");
    await page.getByRole("button", { name: "Next alert" }).tap();
    await checkEdges(page, "1 of 2");
  }, narrow);
}, 60_000);

async function checkEdges(page, position) {
  const { panel } = await seen(page);
  const count = page.locator("[data-alert-position]");
  expect(await count.textContent()).toBe(position);
  expect((await count.boundingBox()).width).toBeLessThanOrEqual(1);
  for (const [name, side] of [["Previous alert", panel.left], ["Next alert", panel.right]]) {
    const step = page.getByRole("button", { name });
    expect(await step.getAttribute("aria-describedby")).toBe(await count.getAttribute("id"));
    const box = await step.boundingBox();
    expect(box.x + box.width / 2).toBeCloseTo(side, 0);
    expect(box.y + box.height / 2).toBeCloseTo((panel.top + panel.bottom) / 2, 0);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize().width);
    // Hit-test both ends of the touch target, from the screen edge up
    // to the inset where the text and options start.
    if (page.viewportSize().width === 320) {
      expect(await step.evaluate((button) => {
        const rect = button.getBoundingClientRect();
        const centre = rect.top + rect.height / 2;
        const x = button.dataset.alertStep === "-1" ? [1, 29] : [innerWidth - 2, innerWidth - 29];
        return x.every((at) => [-19, 19].every((dy) => button.contains(document.elementFromPoint(at, centre + dy))));
      })).toBe(true);
    }
    expect(await step.evaluate((button) => {
      const rect = button.getBoundingClientRect();
      const avoids = [...document.querySelectorAll("[data-alert-mark], [data-alert-fold], [data-alert-send], .alert-option")];
      return avoids.every((other) => {
        const b = other.getBoundingClientRect();
        return rect.right <= b.left || b.right <= rect.left || rect.bottom <= b.top || b.bottom <= rect.top;
      });
    })).toBe(true);
  }
}

it("moves keyboard focus to the next alert's collapse control after answering", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await open(page, basePath, { alerts: [choice, update] });
    await holdAnswers(page);
    await page.getByRole("radio", { name: "An empty one" }).click();
    await page.getByRole("button", { name: "Send answer" }).press("Enter");
    await showing(page, update);
    expect(await page.getByRole("button", { name: "Collapse update" }).evaluate((el) => el === document.activeElement)).toBe(true);
    expect(await page.locator("[data-alert-steps]").isVisible()).toBe(false);
  }, narrow);
}, 60_000);

it("keeps both chevrons clear of the corners on a one-line desktop update", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await open(page, basePath, { alerts: [update, choice], snooze: true });
    await page.getByRole("button", { name: "Next alert" }).click();
    await page.locator(".alert-panel").hover();
    await checkEdges(page, "2 of 2");
  }, { width: 1100, height: 800 });
}, 60_000);
