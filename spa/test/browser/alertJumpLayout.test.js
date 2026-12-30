// From an alert's card to the message it was raised with (#538), in the
// production chat: loaded, not loaded, missing, and opened from a link.
// The rules behind it are in test/alertJump.test.js and test/messageJump.test.js.
import { afterAll, beforeAll, expect, it } from "vitest";
import { alertOf } from "../alertsFixture.js";
import { comment, task as wireTask } from "../trackerWireFixture.js";
import { captureLayout, openLayoutSession } from "./layoutHarness.mjs";
import { LAYOUTS, longChatModules, mountLongChat, readsIn } from "./longChatSeed.mjs";
import { mountSidePanel, openInboxChat, SIDE_PANEL_AGENTS, SIDE_PANEL_DEVICE, SIDE_PANEL_PROJECT, sidePanelModuleGroups } from "./sidePanelSeed.mjs";

const taskJumpModules = {
  alerts: "src/core/alertCache.js", events: "src/core/changeEvents.js", links: "src/core/alertWanted.js",
  tracker: "src/core/trackerCache.js",
};

let session;
beforeAll(async () => {
  const groups = [...sidePanelModuleGroups(taskJumpModules), Object.values(longChatModules)];
  session = await openLayoutSession({ moduleGroups: groups });
}, 60_000);
afterAll(() => session?.close());

const DEVICE = "mark-device";
const raisedAt = (sequence, fields = {}) => alertOf({
  id: `al-${sequence}`, place: { project_id: "mark-project", agent_id: "mark-agent" },
  source: { kind: "agent", entity_id: "mark-run", agent_id: "mark-agent", message_id: `message-${sequence}` },
  text: `Should the change in message ${sequence} go ahead?`, ...fields,
});
const ask = (sequence) => raisedAt(sequence, { created_at: "2026-12-23T10:00:00Z", selection: "single",
  options: [{ id: "o1", label: "Yes, go ahead" }, { id: "o2", label: "Not yet" }] });
const CHAT = { total: 401, every: 20 };

const inChat = ({ size }, seed, check, before) => session.withPage(async ({ page, basePath }) => {
  await mountLongChat(page, basePath, { ...CHAT, ...seed }, { before: () => before?.(page) });
  await page.locator(".alert-panel:not([hidden])").waitFor();
  await check(page);
}, size);
const go = (page) => page.getByRole("button", { name: "Go to message" });

/** Marked, whole or from its top, and between the chat's top and the card. */
async function landedOn(page, sequence) {
  await page.waitForFunction((wanted) => {
    const row = document.querySelector(`#rail-body .thread-message[data-sequence="${wanted}"]`);
    if (!row?.classList.contains("thread-message-target")) return false;
    const box = row.getBoundingClientRect(), body = document.querySelector("#rail-body").getBoundingClientRect();
    const floor = document.querySelector(".alert-panel").getBoundingClientRect().top;
    const composer = [...document.querySelectorAll("#agent-rail textarea")].at(-1).getBoundingClientRect().top;
    return box.top >= body.top && box.bottom <= Math.min(floor, composer);
  }, sequence, { timeout: 15_000 });
}
const topOf = (page, sequence) => page.locator(`#rail-body .thread-message[data-sequence="${sequence}"]`)
  .evaluate((row) => row.getBoundingClientRect().top);

it.each(LAYOUTS)("goes to a loaded message on $layout and leaves the card and the draft alone", async (at) => {
  await inChat(at, { alerts: [ask(388), raisedAt(40, { kind: "update", created_at: "2026-12-23T11:00:00Z" })] }, async (page) => {
    const [jump, mark] = await Promise.all([go(page).boundingBox(), page.locator("[data-alert-mark]").boundingBox()]);
    expect(jump.x).toBeGreaterThanOrEqual(mark.x + mark.width);
    expect(jump.y).toBeLessThan(mark.y + mark.height);
    await captureLayout(page, `alert-jump-card-${at.layout}.png`);
    const reply = page.locator("#agent-rail textarea").last();
    await page.getByRole("radio", { name: "Not yet" }).click();
    await reply.fill("A reply in progress");
    await go(page).click();
    await landedOn(page, 388);
    await captureLayout(page, `alert-jump-landed-${at.layout}.png`);
    expect(await readsIn(page, "thread.page")).toEqual([]);
    expect(await page.locator("[data-alert-position]").innerText()).toBe("1 of 2");
    expect(await page.getByRole("radio", { name: "Not yet" }).isChecked()).toBe(true);
    expect(await reply.inputValue()).toBe("A reply in progress");
    expect(await reply.evaluate((field) => document.activeElement === field)).toBe(true);
    await page.waitForFunction(() => !document.querySelector(".thread-message-target"));
  });
}, 60_000);

it.each(LAYOUTS)("loads the history to a message on $layout, showing that it does", async (at) => {
  await inChat(at, { slow: 1500, alerts: [raisedAt(40, { kind: "update" })] }, async (page) => {
    await go(page).click();
    await page.locator('[data-alert-go][aria-busy="true"]').waitFor();
    await captureLayout(page, `alert-jump-loading-${at.layout}.png`);
    await landedOn(page, 40);
    await captureLayout(page, `alert-jump-older-${at.layout}.png`);
    await page.locator("[data-alert-go]:not([aria-busy])").waitFor();
  });
}, 60_000);

it.each(LAYOUTS)("keeps the newest message clear of the card on $layout", async (at) => {
  await inChat(at, { alerts: [ask(401)] }, async (page) => {
    await page.locator("#rail-body").evaluate((body) => { body.scrollTop = 0; });
    await go(page).click();
    await landedOn(page, 401);
  });
}, 60_000);

it("says when the load failed, and goes there on the next press", async () => {
  await inChat(LAYOUTS[0], { failing: 1, alerts: [ask(40)] }, async (page) => {
    await go(page).click();
    await page.getByText("Could not load that message").first().waitFor();
    await captureLayout(page, "alert-jump-failed-phone.png");
    await page.locator("[data-alert-go]:not([aria-busy])").waitFor();
    await go(page).click();
    await landedOn(page, 40);
  });
}, 60_000);

it("says when the message is gone", async () => {
  await inChat(LAYOUTS[0], { start: 200, alerts: [ask(40)] }, async (page) => {
    await go(page).click();
    await page.getByText("That message is no longer in this conversation").first().waitFor();
  });
}, 60_000);

/** Presses a Needs you row's link, as before the chat it opens is mounted. */
const pressLink = (page, alert) => page.evaluate(({ DEVICE, alert }) => {
  const { source, wanted } = window.__layoutModules;
  wanted.installAlertLinks(document);
  const { attributes } = source.alertLink(DEVICE, alert);
  document.body.insertAdjacentHTML("beforeend", `<a id="needs-row" href="#"${attributes}></a>`);
  const link = document.querySelector("#needs-row");
  link.addEventListener("click", (event) => event.preventDefault());
  link.click();
  link.remove();
}, { DEVICE, alert });

it.each(LAYOUTS.flatMap((at) => [[at, 388], [at, 40]]))("lands on the message from a link, $layout, message %s", async (at, sequence) => {
  const alert = ask(sequence);
  await inChat(at, { slow: 100, alerts: [alert] }, async (page) => {
    await landedOn(page, sequence);
    const top = await topOf(page, sequence);
    // Opening the chat places the reader too, and must not take them back.
    await page.waitForTimeout(2500);
    expect(Math.abs(await topOf(page, sequence) - top)).toBeLessThan(2);
  }, (page) => pressLink(page, alert));
}, 60_000);

const TASK_ID = "task-612";
const TASK_TITLE = "Prepare the release notes";
const TASK_AGENT = SIDE_PANEL_AGENTS[0];
const TASK_URL = `#/device/${SIDE_PANEL_DEVICE}/project/${SIDE_PANEL_PROJECT}/tasks/${TASK_ID}`;
const TASK_CASES = [
  { place: "with the task closed", target: "note-22" },
  { place: "with a snoozed question on a different comment", target: "note-22", start: "note-50", snoozed: true, opened: true },
  { place: "with the task already on that comment", target: "note-22", opened: true },
  { place: "after scrolling away from that comment", target: "note-22", opened: true, scrolled: true },
  { place: "with the task closed and an older comment to load", target: "note-03", older: true },
  { place: "with an older comment missing from the loaded history", target: "note-03", opened: true, older: true },
  { place: "without a comment on the alert" },
];
const taskComment = (id) => `#comment-${id}`;
const commentText = (id) => `Release note ${id.slice(-2)}. These are the checks for the preview.`;

function taskJumpHistory({ target, older }) {
  const task = wireTask({ id: TASK_ID, project_id: SIDE_PANEL_PROJECT, number: 612, title: TASK_TITLE, body: "The preview release.",
    status: "in_progress", level: "muted", watched: false, read_through: "note-50", unread_count: 0,
    identities: { [TASK_AGENT]: { agent_id: TASK_AGENT, name: TASK_AGENT, available: true } },
  });
  const timeline = target ? Array.from({ length: 50 }, (_, index) => {
    const id = `note-${String(index + 1).padStart(2, "0")}`;
    return comment({ id, task_id: TASK_ID, author: { kind: "project_agent", agent_id: TASK_AGENT }, body: commentText(id),
      created_at: new Date(Date.UTC(2026, 11, 23, 9, index)).toISOString() });
  }) : [];
  const detail = { task, timeline: older ? timeline.slice(25) : timeline };
  if (!older) return { detail, anchorPage: null };
  const paging = { timeline_incarnation: "release-notes-history", timeline_read_through: "note-50" };
  return { detail: { ...detail, ...paging, has_more: true, next_cursor: "before-26" },
    anchorPage: { ...paging, task, timeline: timeline.slice(0, 12), has_more: false, next_cursor: null } };
}

async function seedTaskJump({ detail, anchorPage, alert, deviceId }) {
  const { alerts, contexts, events, links, tracker } = window.__layoutModules;
  const task = detail.task;
  await tracker.writeTasksRecord(deviceId, task.project_id, { tasks: [task], columns: [] });
  await tracker.writeTaskRecord(deviceId, task.project_id, task.id, detail);
  links.installAlertLinks();
  window.__taskAnchorReads = [];
  if (anchorPage) {
    const call = async (method, params) => {
      if (method === "session.hello") return { api_version: "3.70.0", capabilities: ["tasks.timelinePaged", "alerts.v1"],
        events: ["alerts.changed"], push_events: false };
      if (method === "tasks.get") {
        if (!params.timeline_anchor) return detail;
        window.__taskAnchorReads.push(params.timeline_anchor);
        return anchorPage;
      }
      if (method === "alerts.list") return { alerts: [alert], revision: alert.revision };
      return new Promise(() => {});
    };
    const context = contexts.adoptDeviceSession({ deviceId, call, close() {}, peer() {}, onCarrier() {}, onPush() {} });
    const authority = contexts.greetingInFlight(context);
    await events.greetBridge(call, { deviceId, isCurrent: authority.current, install(selection) {
      const adapter = selection.create(call);
      contexts.adoptBridgeSelection(context, selection, adapter, authority);
      return adapter;
    } });
  }
  await alerts.rememberAlertSupport(deviceId, { alerts: { v1: true } });
  await alerts.writeOpenAlerts(deviceId, { alerts: [alert], revision: alert.revision });
}

/** The task content must be inside its reading area and in front of the inbox. */
function taskContentExposed(selector) {
  const element = document.querySelector(selector);
  if (!element?.checkVisibility()) return false;
  const pane = document.querySelector("#task-pane");
  const viewport = pane.getBoundingClientRect();
  const head = pane.querySelector(".task-page-head").getBoundingClientRect();
  const bar = pane.querySelector("[data-task-comment-bar]")?.getBoundingClientRect();
  const { left, right, top, bottom } = element.getBoundingClientRect();
  const readingTop = element.closest(".task-page-head") ? viewport.top : head.bottom;
  if (left < 0 || right > innerWidth || top < Math.max(0, readingTop) || bottom > Math.min(innerHeight, viewport.bottom, bar?.top ?? Infinity)) return false;
  return element.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
}

async function openAgentOverTask(page, { target, scrolled, older }, route) {
  await page.evaluate((route) => window.__layoutModules.app.go(route), route);
  if (!older) await page.waitForFunction(taskContentExposed, `${taskComment(target)}.task-comment-target .task-comment-body`, { timeout: 5000 });
  if (scrolled) {
    await page.locator("#task-pane").evaluate((pane) => { pane.scrollTop = pane.scrollHeight; });
    expect(await page.evaluate(taskContentExposed, `${taskComment(target)} .task-comment-body`)).toBe(false);
  }
  // Opening a comment's author keeps the task's exact address in the browser.
  await page.locator(`${taskComment(scrolled || older ? "note-50" : target)} [data-task-author-chat]`).click();
}

it.each(LAYOUTS.flatMap(({ layout, size }) => TASK_CASES.map((scenario) => ({ layout, size, ...scenario }))))(
  "follows On #612 on $layout $place", async ({ layout, size, ...scenario }) => {
    await session.withPage(async ({ page, basePath }) => {
      page.setDefaultTimeout(5000);
      const { target, opened, older, snoozed, start = target } = scenario;
      const alert = alertOf({ source: { kind: "task", task_id: TASK_ID, number: 612, ...(target && { comment_id: target }) },
        place: { project_id: SIDE_PANEL_PROJECT, agent_id: TASK_AGENT }, title: TASK_TITLE, text: "Is the release ready?",
        ...(snoozed && { snooze: { until: null } }) });
      const route = { name: "trackerTask", deviceId: SIDE_PANEL_DEVICE, projectId: SIDE_PANEL_PROJECT, taskId: TASK_ID,
        ...(!older && start && { commentId: start }) };
      const destination = target ? `${TASK_URL}/c/${target}` : TASK_URL;
      await mountSidePanel(page, basePath, { motion: "reduce", modules: taskJumpModules });
      await page.evaluate(seedTaskJump, { ...taskJumpHistory(scenario), alert, deviceId: SIDE_PANEL_DEVICE });
      if (opened) await openAgentOverTask(page, { ...scenario, target: start }, route);
      else await openInboxChat(page, TASK_AGENT);
      if (snoozed) {
        expect(await page.locator("#task-pane [data-alert-fold]").getAttribute("aria-expanded")).toBe("false");
        await page.locator("#agent-rail").getByRole("button", { name: "Show alerts: 1 snoozed question" }).click();
      }

      const link = page.locator("#agent-rail").getByRole("link", { name: "On #612", exact: true });
      expect(await link.getAttribute("href")).toBe(destination);
      const origin = route.commentId ? `${TASK_URL}/c/${route.commentId}` : TASK_URL;
      expect(await page.evaluate(() => location.hash)).toBe(opened ? origin : "#/inbox");
      if (!opened) expect(await page.locator("#task-pane").count()).toBe(0);
      if (older) {
        expect(await page.locator(taskComment(target)).count()).toBe(0);
        expect(await page.evaluate(() => window.__taskAnchorReads)).toEqual([]);
      }
      // A remount can land briefly, then restore focus to the author we
      // opened the chat from and pull the task back to that other comment.
      const samePage = opened && origin === destination ? await page.locator("#task-pane").elementHandle() : null;
      if (layout === "phone") await link.tap();
      else await link.click();

      const content = target ? `${taskComment(target)}.task-comment-target .task-comment-body` : "#task-pane .task-page-title";
      await page.waitForFunction(taskContentExposed, content, { timeout: 5000 });
      if (snoozed) expect(await page.locator("#task-pane [data-alert-text]").isVisible()).toBe(true);
      if (samePage) expect(await samePage.evaluate((pane) => pane.isConnected)).toBe(true);
      expect(await page.evaluate(() => location.hash)).toBe(destination);
      expect(await page.locator(content).innerText()).toContain(target ? commentText(target) : TASK_TITLE);
      expect(await page.evaluate(() => window.__taskAnchorReads)).toEqual(older ? [target] : []);
    }, { ...size, hasTouch: layout === "phone" });
  }, 60_000,
);
