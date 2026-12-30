// @vitest-environment jsdom
// Reading, answering and clearing alerts in the panel (#425): one at a time,
// in any order, with a half-written answer kept while the reader moves.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { alertOf, deferred, listed } from "./alertsFixture.js";
import { sessionAnswering } from "./deviceSessionFixture.js";
import { task as wireTask } from "./trackerWireFixture.js";

const call = vi.hoisted(() => vi.fn());
vi.mock("../src/core/inboxDevices.js", async (original) => ({ ...await original(), deviceCall: () => call }));

const { readAlertRecord, rememberAlertSupport, writeAlerts, writeOpenAlerts } = await import("../src/core/alertCache.js");
const { resumeAlertWrites } = await import("../src/core/alertActions.js");
const { alertDrafts, editAlertDraft } = await import("../src/core/alertDrafts.js");
const { loadAlerts } = await import("../src/core/alertStore.js");
const { createAlertPanelSlot } = await import("../src/core/alertPanel.js");
const { panelAlerts, panelSummary, standOn, stepFrom } = await import("../src/core/alertPanelModel.js");
const { wantAlert } = await import("../src/core/alertWanted.js");
const { adoptDeviceSession, retireDeviceContext } = await import("../src/core/deviceContexts.js");
const { writeTaskRecord } = await import("../src/core/trackerCache.js");

const AGENT = { kind: "agent", agentId: "agent-1" };
const TASK = { kind: "task", taskId: "task-1" };
const minute = (count) => new Date(Date.UTC(2026, 11, 23, 9, count)).toISOString();
const options = [{ id: "o1", label: "Staging" }, { id: "o2", label: "Production" }];
const single = (fields = {}) => alertOf({ id: "al-single", created_at: minute(30), selection: "single", options, text: "Where to?", ...fields });
const multi = (fields = {}) => alertOf({ id: "al-multi", created_at: minute(20), selection: "multi", options, text: "Which ones?", ...fields });
const free = (fields = {}) => alertOf({ id: "al-free", created_at: minute(10), text: "What name?", ...fields });
const update = (fields = {}) => alertOf({ id: "al-update", kind: "update", created_at: minute(40), text: "It is live.", ...fields });

const LOST = "This was already answered, so yours wasn't sent.";

let devices = 0;
let deviceId, slot, panel;
const part = (name) => slot.querySelector(`[data-alert-${name}]`);
const text = () => part("text").textContent;
const option = (label) => [...slot.querySelectorAll(".alert-option")].find((row) => row.textContent.includes(label)).querySelector("input");
const next = () => slot.querySelector('[data-alert-step="1"]').click();
const write = (words) => {
  if (part("words").hidden) part("custom").click();
  part("words").value = words;
  part("words").dispatchEvent(new Event("input", { bubbles: true }));
};
const sent = () => call.mock.calls.map(([method, { operation_id: _id, ...params }]) => [method, params]);
const answered = (alert, applied = true, resolution = { by: { kind: "user" }, at: minute(50) }) => ({
  applied, alert: { ...alert, revision: alert.revision + 100, state: "answered", resolution },
});

async function open(alerts, { place = AGENT, supported = true, snooze = false, shows = supported && alerts.length > 0 } = {}) {
  await rememberAlertSupport(deviceId, { alerts: { v1: supported, snooze } });
  await writeAlerts(deviceId, alerts);
  panel = createAlertPanelSlot({ deviceId, nameOf: (id) => ({ "agent-2": "Release manager" })[id] });
  panel.show(slot, place);
  if (shows) await vi.waitFor(() => expect(slot.hidden).toBe(false));
}

beforeEach(() => {
  deviceId = `panel-device-${++devices}`;
  document.body.innerHTML = '<div id="slot" hidden></div><textarea id="reply"></textarea>';
  slot = document.querySelector("#slot");
  call.mockReset();
});
afterEach(() => panel?.dispose());

describe("which alert the panel stands on", () => {
  const alerts = [{ id: "a" }, { id: "b" }, { id: "c" }];

  it("stays on the reader's alert, and takes the next one's place when it ends", () => {
    expect(standOn(alerts, { id: "c", index: 0 })).toEqual({ id: "c", index: 2 });
    expect(standOn(alerts, { id: "gone", index: 1 })).toEqual({ id: "b", index: 1 });
    expect(standOn(alerts, { id: "gone", index: 9 })).toEqual({ id: "c", index: 2 });
  });

  it("steps round the ends", () => {
    expect(stepFrom(alerts, { index: 2 }, 1).id).toBe("a");
    expect(stepFrom(alerts, { index: 0 }, -1).id).toBe("c");
  });

  it("puts questions before updates and says how many of each", () => {
    const shown = panelAlerts({ open: [update(), free(), single()], drafts: {}, held: () => null, place: AGENT });
    expect(shown.map(({ id }) => id)).toEqual(["al-single", "al-free", "al-update"]);
    expect(panelSummary(shown)).toEqual({ ask: true, count: 2, label: "2 questions, 1 update" });
  });

  it("puts active alerts first and includes snoozed alerts in the accessible name", () => {
    const snoozed = (alert) => alert.id === "al-single";
    const shown = panelAlerts({ open: [update(), single()], drafts: {}, held: () => null, place: AGENT, snoozed });
    expect(shown.map(({ id }) => id)).toEqual(["al-update", "al-single"]);
    expect(panelSummary(shown, snoozed)).toEqual({ ask: false, count: 1, label: "1 update, 1 snoozed" });
    expect(panelSummary([single()], snoozed)).toEqual({ ask: true, count: 1, label: "1 snoozed question", snoozed: true });
  });
});

describe("the folded alert panel", () => {
  function expectPill(mark, count, summary) {
    const fold = part("fold");
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(fold.getAttribute("aria-label")).toContain(summary);
    expect(part("symbol").textContent).toBe(mark);
    expect(fold.querySelector(".alert-panel-count").textContent).toBe(String(count));
  }

  it("keeps focus on the same button and preserves a half-written answer", async () => {
    await open([multi()]);
    option("Production").click();
    write("After the backup");
    const fold = part("fold");
    fold.focus();
    fold.click();
    expectPill("?", 1, "1 question");
    expect(document.activeElement).toBe(fold);
    fold.click();
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(fold);
    expect(option("Production").checked).toBe(true);
    expect(part("words").value).toBe("After the backup");
  });

  it("counts only open questions ahead of updates without changing the selected alert", async () => {
    const question = single();
    await open([update(), update({ id: "al-older", created_at: minute(5), text: "Deploying." }), question, free()]);
    wantAlert(deviceId, "al-update");
    part("fold").click();
    expectPill("?", 2, "2 questions, 2 updates");
    await writeAlerts(deviceId, [answered(question).alert]);
    await vi.waitFor(() => expectPill("?", 1, "1 question, 2 updates"));
    part("fold").click();
    expect(part("title").textContent).toBe("Update");
    expect(text()).toBe("It is live.");
  });
});

describe("new alerts during a visit", () => {
  const snooze = { until: null };
  const taskFields = { source: { kind: "task", task_id: TASK.taskId, number: 12 },
    place: { project_id: "proj-1", task_ids: [TASK.taskId] } };
  const fold = () => part("fold").click();
  const folded = () => expect(part("fold").getAttribute("aria-expanded")).toBe("false");
  const showing = (alert) => {
    expect(part("fold").getAttribute("aria-expanded")).toBe("true");
    expect(text()).toBe(alert.text);
  };

  it.each([[AGENT, {}], [TASK, taskFields]])("opens the first live alert after returning to an empty %o", async (place, fields) => {
    const first = single(fields);
    await open([first], { place });
    fold();
    await writeAlerts(deviceId, [answered(first).alert]);
    await vi.waitFor(() => expect(slot.hidden).toBe(true));
    panel.show(slot, place === AGENT ? TASK : AGENT);
    panel.show(slot, place);
    expect(slot.hidden).toBe(true);
    const live = update(fields);
    await writeAlerts(deviceId, [live]);
    await vi.waitFor(() => showing(live));
  });

  it("keeps the first live alert folded when its task is snoozed", async () => {
    const task = wireTask({ id: TASK.taskId, project_id: "proj-1", number: 12, snooze });
    await writeTaskRecord(deviceId, task.project_id, task.id, { task, timeline: [] });
    await open([], { place: TASK });
    await loadAlerts([deviceId]);
    expect(slot.hidden).toBe(true);
    await writeAlerts(deviceId, [single(taskFields)]);
    await vi.waitFor(() => expect(part("fold").getAttribute("aria-label")).toContain("1 snoozed question"));
    folded();
  });

  it("treats a cold read of a snoozed alert as the initial display", async () => {
    await open([single({ snooze })], { shows: false });
    expect(slot.hidden).toBe(true);
    await vi.waitFor(() => expect(slot.hidden).toBe(false));
    folded();
  });

  it.each([[AGENT, {}], [TASK, taskFields]])("opens once for each new update or ask in %o without taking the caret", async (place, fields) => {
    const first = single(fields);
    const second = update(fields);
    const third = free(fields);
    await open([first], { place });
    fold();
    const composer = document.querySelector("#reply");
    composer.value = "Keep this";
    composer.focus();
    composer.setSelectionRange(2, 5);
    await writeAlerts(deviceId, [second]);
    await vi.waitFor(() => showing(second));
    expect(document.activeElement).toBe(composer);
    expect([composer.value, composer.selectionStart, composer.selectionEnd]).toEqual(["Keep this", 2, 5]);

    fold();
    await writeAlerts(deviceId, [{ ...second, revision: second.revision + 1, text: "Edited" }]);
    await writeAlerts(deviceId, [second, single({ ...fields, id: "quiet", snooze })]);
    await vi.waitFor(() => expect(part("fold").getAttribute("aria-label")).toContain("1 snoozed"));
    panel.dispose();
    panel.show(slot, place);
    folded();
    await writeAlerts(deviceId, [third]);
    await vi.waitFor(() => showing(third));
  });

  it("opens on a new active alert after the last active alert was snoozed", async () => {
    const first = free();
    const second = update();
    await open([first]);
    write("Saved draft");
    part("words").blur();
    await writeAlerts(deviceId, [{ ...first, revision: first.revision + 1, snooze }]);
    await vi.waitFor(folded);
    await writeAlerts(deviceId, [second]);
    await vi.waitFor(() => showing(second));
    next();
    expect(part("words").value).toBe("Saved draft");
  });

  it("keeps the pill through a list refill, including a gap and previously unseen history", async () => {
    const first = single();
    const historical = update();
    await open([first]);
    fold();
    await writeOpenAlerts(deviceId, { alerts: [], revision: historical.revision });
    await vi.waitFor(() => expect(slot.hidden).toBe(true));
    await writeOpenAlerts(deviceId, { alerts: [first, historical], revision: historical.revision });
    await vi.waitFor(() => expect(slot.hidden).toBe(false));
    folded();
    const live = free();
    await writeAlerts(deviceId, [live]);
    await vi.waitFor(() => showing(live));
  });

  it("does not count an alert received in another conversation as an arrival on return", async () => {
    await open([single()]);
    fold();
    panel.show(slot, TASK);
    await writeAlerts(deviceId, [update(), free(taskFields)]);
    await vi.waitFor(() => expect(slot.hidden).toBe(false));
    panel.show(slot, AGENT);
    folded();
    expect(part("fold").getAttribute("aria-label")).toContain("1 question, 1 update");
  });

  it("checks a new alert's own source before opening and ignores the end of its snooze", async () => {
    const task = wireTask({ id: TASK.taskId, project_id: "proj-1", number: 12 });
    await writeTaskRecord(deviceId, task.project_id, task.id, { task: { ...task, snooze }, timeline: [] });
    await open([single()]);
    fold();
    await writeAlerts(deviceId, [update({ source: taskFields.source })]);
    await vi.waitFor(() => expect(part("fold").getAttribute("aria-label")).toContain("1 snoozed"));
    folded();
    await writeTaskRecord(deviceId, task.project_id, task.id, { task, timeline: [] });
    await vi.waitFor(() => expect(part("fold").getAttribute("aria-label")).toContain("1 question, 1 update"));
    folded();
  });
});

describe("opening a conversation with snoozed alerts", () => {
  const snooze = { until: null };
  const onTask = { source: { kind: "task", task_id: TASK.taskId, number: 12 },
    place: { project_id: "proj-1", task_ids: [TASK.taskId] } };
  const expanded = () => part("fold").getAttribute("aria-expanded") === "true";

  it.each([[AGENT, {}], [TASK, onTask]])("starts %o folded on the first cached paint, once per visit", async (place, fields) => {
    const question = free({ ...fields, snooze });
    await rememberAlertSupport(deviceId, { alerts: { v1: true } });
    await writeAlerts(deviceId, [question]);
    await loadAlerts([deviceId]);
    await editAlertDraft(deviceId, question.id, { optionIds: [], text: "Saved answer" });
    panel = createAlertPanelSlot({ deviceId });
    panel.show(slot, place);
    expect(expanded()).toBe(false);
    expect(part("card").hidden).toBe(true);
    part("fold").click();
    expect(part("words").value).toBe("Saved answer");
    await writeAlerts(deviceId, [{ ...question, revision: question.revision + 1, text: "Changed elsewhere" }]);
    await vi.waitFor(() => expect(text()).toBe("Changed elsewhere"));
    panel.dispose();
    panel = createAlertPanelSlot({ deviceId });
    panel.show(slot, place);
    expect(expanded()).toBe(true);
    panel.show(slot, place === AGENT ? TASK : AGENT);
    panel.show(slot, place);
    expect(expanded()).toBe(false);
    part("fold").click();
    expect(part("words").value).toBe("Saved answer");
  });

  it("waits for the first open alerts and keeps a manual reopen through later reads", async () => {
    await open([]);
    await loadAlerts([deviceId]);
    expect(slot.hidden).toBe(true);
    await writeAlerts(deviceId, [single({ snooze }), update({ snooze })]);
    await vi.waitFor(() => expect(slot.hidden).toBe(false));
    expect(expanded()).toBe(false);
    expect(part("count").textContent).toBe("2");
    part("fold").click();
    panel.show(slot, AGENT);
    expect(expanded()).toBe(true);
  });

  it("keeps a task chat's manual reopen when its page opens beside it and the chat remounts", async () => {
    await open([free({ ...onTask, snooze })], { place: TASK });
    part("fold").click();
    const page = createAlertPanelSlot({ deviceId, surface: {} });
    const other = document.createElement("div");
    try {
      page.show(other, TASK);
      expect(other.querySelector("[data-alert-card]").hidden).toBe(true);
      panel.dispose();
      panel.show(slot, TASK);
      expect(expanded()).toBe(true);
    } finally { page.dispose(); }
  });

  it("uses the task's snooze even when the alert has none of its own", async () => {
    const task = wireTask({ id: TASK.taskId, project_id: "proj-1", number: 12, snooze });
    await writeTaskRecord(deviceId, task.project_id, task.id, { task, timeline: [] });
    await rememberAlertSupport(deviceId, { alerts: { v1: true } });
    await writeAlerts(deviceId, [free(onTask)]);
    await loadAlerts([deviceId]);
    panel = createAlertPanelSlot({ deviceId });
    panel.show(slot, TASK);
    expect(expanded()).toBe(false);
    expect(part("fold").getAttribute("aria-label")).toContain("1 snoozed question");
  });

  it.each([false, true])("never expands while reading a cached source snooze (alerts loaded: %s)", async (loaded) => {
    const task = wireTask({ id: TASK.taskId, project_id: "proj-1", number: 12, snooze });
    if (loaded) {
      await rememberAlertSupport(deviceId, { alerts: { v1: true } });
      await writeAlerts(deviceId, [free(onTask)]);
      await loadAlerts([deviceId]);
    }
    await writeTaskRecord(deviceId, task.project_id, task.id, { task, timeline: [] });
    const paints = [];
    const watcher = new MutationObserver(() => {
      if (!slot.hidden) paints.push(expanded());
    });
    watcher.observe(slot, { subtree: true, attributes: true, attributeFilter: ["aria-expanded"] });
    try {
      if (loaded) {
        panel = createAlertPanelSlot({ deviceId });
        panel.show(slot, TASK);
      } else await open([free(onTask)], { place: TASK });
      await vi.waitFor(() => expect(expanded()).toBe(false));
      expect(paints).toEqual([false]);
    } finally { watcher.disconnect(); }
  });

  it("leaves the pill in place at the deadline but opens active on the next visit", async () => {
    const end = Date.now() + 60_000;
    await open([free({ snooze: { until: new Date(end).toISOString() } })]);
    expect(expanded()).toBe(false);
    const now = vi.spyOn(Date, "now").mockReturnValue(end);
    try {
      window.dispatchEvent(new Event("pageshow"));
      await vi.waitFor(() => expect(slot.classList.contains("is-snoozed")).toBe(false));
      expect(expanded()).toBe(false);
      panel.show(slot, TASK);
      panel.show(slot, AGENT);
      expect(expanded()).toBe(true);
    } finally { now.mockRestore(); }
  });

  it("opens the specific snoozed alert requested before the cache arrives", async () => {
    wantAlert(deviceId, "al-free");
    await open([single({ snooze }), free({ snooze })]);
    expect(expanded()).toBe(true);
    expect(text()).toBe("What name?");
    panel.show(slot, AGENT);
    expect(expanded()).toBe(true);
    panel.show(slot, TASK);
    panel.show(slot, AGENT);
    expect(expanded()).toBe(false);
  });
});

describe("a parent's panel", () => {
  const source = { kind: "task", task_id: "leaf", number: 73, comment_id: "question" };
  const leaf = { source, place: { project_id: "proj-1", task_ids: ["leaf", "middle", TASK.taskId] } };
  const own = { source: { kind: "task", task_id: TASK.taskId, number: 70, comment_id: "own" },
    place: { project_id: "proj-1", task_ids: [TASK.taskId] } };

  it("expands for a new descendant and switches between its link and the parent's jump", async () => {
    await open([update(own)], { place: TASK });
    part("fold").click();
    await writeAlerts(deviceId, [free(leaf)]);
    await vi.waitFor(() => expect(text()).toBe("What name?"));
    expect(part("position").textContent).toBe("1 of 2");
    expect(part("source").textContent).toBe("On #73");
    expect(part("go").hidden).toBe(true);
    next();
    expect(part("go").hidden).toBe(false);
    expect(part("source").hidden).toBe(true);
  });

  it("includes muted and snoozed alerts, leaving out the one an agent holds", async () => {
    await writeTaskRecord(deviceId, "proj-1", "leaf", { task: wireTask({ id: "leaf", level: "muted" }), timeline: [] });
    const hidden = single({ ...leaf, holder: { kind: "agent", agent_id: "other" } });
    await open([hidden, multi({ ...leaf, snooze: { until: null } }), update(own), free(leaf)], { place: TASK });
    expect(part("position").textContent).toBe("1 of 3");
    expect(text()).toBe("What name?");
    next();
    expect(text()).toBe("It is live.");
    next();
    expect(text()).toBe("Which ones?");
    expect(slot.classList.contains("is-snoozed")).toBe(true);
  });

  it("finds a muted child placed on an agent from its cached task link", async () => {
    const task = wireTask({ id: "leaf", level: "muted", links: { parent_task_id: TASK.taskId } });
    await writeTaskRecord(deviceId, "proj-1", task.id, { task, timeline: [] });
    await open([free({ source })], { place: TASK });
    expect(part("source").textContent).toBe("On #73");
  });

  it("records a reply only on the source and removes the question from both panels", async () => {
    const { answerRows } = await import("../src/core/alertReplies.js");
    const alert = free(leaf);
    call.mockResolvedValue(answered(alert, true, { by: { kind: "user" }, at: minute(50), text: "Build" }));
    await open([alert], { place: TASK });
    const child = { kind: "task", taskId: source.task_id };
    const page = createAlertPanelSlot({ deviceId, surface: child });
    const host = document.body.appendChild(document.createElement("div"));
    try {
      page.show(host, child);
      expect(host.querySelector("[data-alert-text]").textContent).toBe(alert.text);
      write("Build");
      part("send").click();
      await vi.waitFor(() => expect(sent()).toEqual([["alerts.answer", { alert_id: alert.id, text: "Build" }]]));
      await vi.waitFor(() => expect(slot.hidden && host.hidden).toBe(true));
      await vi.waitFor(() => expect(answerRows(deviceId, child, [])).toMatchObject([{ target: source.comment_id }]));
      expect(answerRows(deviceId, TASK, [])).toEqual([]);
    } finally { page.dispose(); }
  });

  it("snoozes the descendant by id and opens it folded at the source", async () => {
    const alert = free(leaf);
    adoptDeviceSession(sessionAnswering({ call }, deviceId));
    try {
      const snoozed = { ...alert, snooze: { until: null }, revision: alert.revision + 1 };
      call.mockResolvedValue({ applied: true, alert: snoozed });
      await open([alert], { place: TASK, snooze: true });
      part("snooze").click();
      document.querySelectorAll('[role="menuitem"]').item(4).click();
      await vi.waitFor(() => expect(sent()).toEqual([["alerts.snooze", { alert_id: alert.id, until: null }]]));
      await vi.waitFor(async () => expect((await readAlertRecord(deviceId)).alerts[alert.id]).toEqual(snoozed));
      expect(part("fold").getAttribute("aria-expanded")).toBe("false");
      panel.show(slot, { kind: "task", taskId: source.task_id });
      await vi.waitFor(() => expect(part("fold").getAttribute("aria-label")).toBe("Show alerts: 1 snoozed question"));
    } finally { retireDeviceContext(deviceId); }
  });

  it("clears the original alert by id", async () => {
    const alert = update(leaf);
    call.mockResolvedValue({ applied: true, alert: { ...alert, state: "cleared", revision: alert.revision + 1 } });
    await open([alert], { place: TASK });
    part("clear").click();
    await vi.waitFor(() => expect(sent()).toEqual([["alerts.clear", { alert_id: alert.id }]]));
    await vi.waitFor(() => expect(slot.hidden).toBe(true));
  });
});

describe("snoozing in the panel", () => {
  beforeEach(() => { adoptDeviceSession(sessionAnswering({ call }, deviceId)); });
  afterEach(() => { retireDeviceContext(deviceId); });

  it.each([free, update])("folds on the last snooze and stays open if reopened before confirmation", async (make) => {
    const alert = make();
    const snoozed = { ...alert, revision: alert.revision + 1, snooze: { until: null } };
    const confirmation = deferred();
    call.mockReturnValue(confirmation.promise);
    await open([alert], { snooze: true });
    if (alert.kind === "ask") write("Keep my draft");
    const control = part("snooze");
    expect(control.nextElementSibling).toBe(part("clear"));
    expect(part("snooze-chevron").hidden).toBe(false);
    control.click();
    const choices = [...document.querySelectorAll('[role="menuitem"]')];
    expect(choices.map((item) => item.textContent)).toEqual(["1 hour", "6 hours", "12 hours", "Tomorrow morning", "Until I unsnooze"]);
    choices.at(-1).click();
    await vi.waitFor(() => expect(sent()).toEqual([["alerts.snooze", { alert_id: alert.id, until: null }]]));
    const fold = part("fold");
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(fold);
    expect(slot.classList.contains("is-snoozed")).toBe(true);
    expect(part("pill").textContent.replace(/\s/g, "")).toBe(alert.kind === "ask" ? "?1" : "!1");
    fold.click();
    confirmation.resolve({ alert: snoozed, applied: true });
    await vi.waitFor(async () => expect((await readAlertRecord(deviceId)).alerts[alert.id]).toEqual(snoozed));
    panel.show(slot, AGENT);
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    if (alert.kind === "ask") expect(part("words").value).toBe("Keep my draft");
    expect(text()).toBe(alert.text);
    expect(part("snooze-status").textContent).toContain("Snoozed until you unsnooze");
    expect(part("clear").hidden).toBe(false);
    expect(part("send").hidden).toBe(alert.kind === "update");
    expect(part("snooze")).toBe(control);
    expect(control.textContent.trim()).toBe("Unsnooze");
    expect(part("snooze-chevron").hidden).toBe(true);
    expect(document.activeElement).toBe(fold);
  });

  it("folds the last active alert among snoozed ones without taking focus from the composer", async () => {
    const active = update();
    await open([single({ snooze: { until: null } }), active], { snooze: true });
    const reply = document.querySelector("#reply");
    reply.focus();
    await writeAlerts(deviceId, [{ ...active, revision: active.revision + 1, snooze: { until: null } }]);
    await vi.waitFor(() => expect(part("fold").getAttribute("aria-expanded")).toBe("false"));
    expect(part("fold").getAttribute("aria-label")).toBe("Show alerts: 1 snoozed question, 1 snoozed update");
    expect(part("count").textContent).toBe("2");
    expect(document.activeElement).toBe(reply);
    part("fold").click();
    expect(text()).toBe(active.text);
    await writeAlerts(deviceId, [free()]);
    await vi.waitFor(() => expect(text()).toBe("What name?"));
  });

  it("leaves a focused answer alone when the last alert is snoozed elsewhere", async () => {
    const alert = free();
    await open([alert], { snooze: true });
    const words = part("words");
    part("custom").click();
    write("Still typing");
    await writeAlerts(deviceId, [{ ...alert, revision: alert.revision + 1, snooze: { until: null } }]);
    await vi.waitFor(() => expect(part("snooze").textContent.trim()).toBe("Unsnooze"));
    expect(document.activeElement).toBe(words);
    expect(words.value).toBe("Still typing");
    words.blur();
    panel.show(slot, AGENT);
    expect(part("fold").getAttribute("aria-expanded")).toBe("true");
  });

  it("closes an open duration menu and returns its focus to the pill on a remote snooze", async () => {
    const alert = update();
    await open([alert], { snooze: true });
    part("snooze").click();
    expect(document.activeElement.getAttribute("role")).toBe("menuitem");
    await writeAlerts(deviceId, [{ ...alert, revision: alert.revision + 1, snooze: { until: null } }]);
    await vi.waitFor(() => expect(part("fold").getAttribute("aria-expanded")).toBe("false"));
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(part("fold"));
  });

  it("hides the picker on an older bridge and focuses active alerts ahead of snoozed ones", async () => {
    const question = single({ snooze: { until: null } });
    const active = update();
    await open([question, active]);
    expect(part("snooze").hidden).toBe(true);
    expect(text()).toBe(active.text);
    next();
    expect(text()).toBe(question.text);
    expect(slot.classList.contains("is-snoozed")).toBe(true);
    part("fold").click();
    expect(part("pill").textContent.replace(/\s/g, "")).toBe("!1");
    expect(part("fold").getAttribute("aria-label")).toContain("1 update, 1 snoozed");
  });

  it("moves to a live alert when the one opened from Needs you is snoozed", async () => {
    const question = single();
    const active = update();
    await open([question, active], { snooze: true });
    wantAlert(deviceId, question.id);
    expect(text()).toBe(question.text);
    await writeAlerts(deviceId, [{ ...question, revision: question.revision + 1, snooze: { until: null } }]);
    await vi.waitFor(() => expect(text()).toBe(active.text));
    next();
    expect(text()).toBe(question.text);
    expect(slot.classList.contains("is-snoozed")).toBe(true);
  });

  it("unsnoozes the alert and its task separately, using the same primary action", async () => {
    const snooze = { until: null };
    const task = wireTask({ id: TASK.taskId, project_id: "proj-1", number: 12 });
    const alert = free({
      source: { kind: "task", task_id: task.id, number: task.number },
      place: { project_id: task.project_id, task_ids: [task.id] },
    });
    await writeTaskRecord(deviceId, task.project_id, task.id, { task: { ...task, snooze }, timeline: [] });
    call.mockImplementation((method) => method === "alerts.unsnooze"
      ? Promise.resolve({ alert: { ...alert, revision: alert.revision + 1 }, applied: true })
      : Promise.resolve({ task }));
    await open([{ ...alert, snooze }], { place: TASK, snooze: true });
    expect(part("fold").getAttribute("aria-expanded")).toBe("false");
    part("fold").click();
    const control = part("snooze");
    await vi.waitFor(() => expect(part("unsnooze").textContent).toBe("Unsnooze task"));
    expect(control.getAttribute("aria-label")).toBe("Unsnooze alert");
    control.click();
    await vi.waitFor(() => expect(control.getAttribute("aria-label")).toBe("Unsnooze task"));
    expect(slot.classList.contains("is-snoozed")).toBe(true);
    control.click();
    await vi.waitFor(() => expect(sent()).toEqual([
      ["alerts.unsnooze", { alert_id: alert.id }],
      ["tasks.unsnooze", { task_id: task.id }],
    ]));
    await vi.waitFor(() => expect(control.textContent.trim()).toBe("Snooze"));
    expect(slot.classList.contains("is-snoozed")).toBe(false);
  });
});

describe("a repaint with nothing new", () => {
  // The rail refreshes the panel with every message of a working agent.
  it.each([["a question", [single(), free()]], ["an update raised on a task", [update({ source: { kind: "task", task_id: "task-1", number: 12 } })]], ["no alerts", []]])("writes nothing with %s", async (_name, alerts) => {
    await open(alerts);
    await new Promise((resolve) => setTimeout(resolve));
    const writes = new MutationObserver(() => {});
    writes.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    panel.show(slot, AGENT);
    expect(writes.takeRecords().map(({ target, attributeName }) => `${target.className || target.id || target.nodeName}@${attributeName}`)).toEqual([]);
    writes.disconnect();
  });
});

describe("answering", () => {
  it("sends one choice", async () => {
    const alert = single();
    call.mockResolvedValue(answered(alert));
    await open([alert]);
    expect(part("send").disabled).toBe(true);
    option("Staging").click();
    option("Production").click();
    part("send").click();
    await vi.waitFor(() => expect(sent()).toEqual([["alerts.answer", { alert_id: "al-single", option_ids: ["o2"] }]]));
    await vi.waitFor(() => expect(slot.hidden).toBe(true));
  });

  it("sends words in place of a single choice", async () => {
    call.mockResolvedValue(answered(single()));
    await open([single()]);
    option("Staging").click();
    write("Neither");
    expect(option("Staging").checked).toBe(false);
    part("send").click();
    await vi.waitFor(() => expect(sent()).toEqual([["alerts.answer", { alert_id: "al-single", text: "Neither" }]]));
  });

  it("sends several choices with words beside them", async () => {
    call.mockResolvedValue(answered(multi()));
    await open([multi()]);
    option("Staging").click();
    option("Production").click();
    write("Staging first");
    part("send").click();
    await vi.waitFor(() => expect(sent()).toEqual([["alerts.answer", { alert_id: "al-multi", option_ids: ["o1", "o2"], text: "Staging first" }]]));
  });

  it("offers an update only Clear", async () => {
    call.mockResolvedValue({ applied: true, alert: update({ state: "cleared", revision: 9000 }) });
    await open([update()]);
    expect(part("send").hidden).toBe(true);
    expect(part("words").hidden).toBe(true);
    part("clear").click();
    await vi.waitFor(() => expect(sent()).toEqual([["alerts.clear", { alert_id: "al-update" }]]));
  });

  it("goes at once and moves on before the bridge has said anything", async () => {
    const hold = deferred();
    call.mockReturnValue(hold.promise);
    await open([free(), update()]);
    write("Alpha");
    part("send").click();
    await vi.waitFor(() => expect(text()).toBe("It is live."));
    hold.resolve(answered(free()));
  });

  it("comes back with the words, and says they were not sent, when sending fails", async () => {
    call.mockRejectedValue(new Error("The device could not be reached."));
    await open([free()]);
    write("Alpha");
    part("send").click();
    await vi.waitFor(() => expect(part("unsent").hidden).toBe(false));
    expect(part("unsent").textContent).toBe("Your answer wasn't sent. Try again.");
    expect(slot.textContent).not.toContain("could not be reached");
    expect(part("words").value).toBe("Alpha");
    expect(part("send").disabled).toBe(false);
    expect((await readAlertRecord(deviceId)).pending).toEqual({});
  });

  it("shows the standing answer, and what was not sent, when someone else was first", async () => {
    const alert = single();
    call.mockResolvedValue(answered(alert, false, { by: { kind: "agent", agent_id: "agent-2" }, at: minute(45), option_ids: ["o1"] }));
    await open([alert]);
    option("Production").click();
    part("send").click();
    await vi.waitFor(() => expect(part("ending").hidden).toBe(false));
    expect(part("ending").textContent).toContain("Release manager");
    expect(part("ending").textContent).toContain("Staging");
    expect(part("ending").textContent).toMatch(/Yours:\s*Production/);
    part("done").click();
    await vi.waitFor(() => expect(slot.hidden).toBe(true));
  });
});

// The bridge pushes the ended alert to every device, this one included, and the
// push can come before the reply that says whose answer it was.
describe("a push that ends the alert before the reply", () => {
  const production = { by: { kind: "user" }, at: minute(50), option_ids: ["o2"] };
  const staging = { ...production, option_ids: ["o1"] };
  const dismissed = (alert) => ({ applied: true, alert: { ...alert, revision: alert.revision + 100, state: "cleared", resolution: { by: { kind: "user" }, at: minute(50) } } });
  const operations = () => call.mock.calls.map(([, { operation_id: id }]) => id);
  const pending = async () => (await readAlertRecord(deviceId)).pending;
  let said, watcher;

  /** Everything the panel says from here on, however briefly. */
  function listen() {
    said = [];
    watcher = new MutationObserver(() => said.push(slot.textContent));
    watcher.observe(slot, { subtree: true, childList: true, characterData: true });
  }
  const quiet = () => new Promise((resolve) => setTimeout(resolve, 30));
  afterEach(() => watcher?.disconnect());

  /** Send "Production", or clear with `words` half written, with the reply held. */
  async function sendHeld(alert, act) {
    const hold = deferred();
    call.mockReturnValueOnce(hold.promise);
    await open([alert]);
    act();
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
    listen();
    return hold;
  }
  const choose = () => { option("Production").click(); part("send").click(); };
  const clearHalf = () => { write("half"); part("clear").click(); };

  it.each([
    ["Send", single, choose, (alert) => answered(alert, true, production)],
    ["Clear with a half-written answer", free, clearHalf, dismissed],
  ])("says nothing extra after %s", async (_name, make, act, replyTo) => {
    const alert = make();
    const hold = await sendHeld(alert, act);
    await writeAlerts(deviceId, [replyTo(alert).alert]);
    await quiet();
    expect(slot.hidden).toBe(true);
    hold.resolve(replyTo(alert));
    await vi.waitFor(async () => expect(await pending()).toEqual({}));
    expect(alertDrafts(deviceId)).toEqual({});
    expect(slot.hidden).toBe(true);
    expect(said.join()).not.toMatch(/n[o']t sent|by you/);
  });

  it.each([
    ["ours was the one", true, production],
    ["the same user answered otherwise on another device", false, staging],
  ])("asks again after a lost reply, and learns that %s", async (_name, applied, resolution) => {
    const alert = single();
    const hold = await sendHeld(alert, choose);
    await writeAlerts(deviceId, [answered(alert, applied, resolution).alert]);
    hold.reject(new Error("The connection dropped."));
    await quiet();
    expect(slot.hidden).toBe(true);
    call.mockResolvedValue(answered(alert, applied, resolution));
    await resumeAlertWrites(deviceId);
    expect(operations()[1]).toBe(operations()[0]);
    await vi.waitFor(async () => expect(await pending()).toEqual({}));
    if (applied) {
      expect(alertDrafts(deviceId)).toEqual({});
      expect(slot.hidden).toBe(true);
      expect(said.join()).not.toMatch(/n[o']t sent/);
    } else {
      await vi.waitFor(() => expect(slot.hidden).toBe(false));
      expect(part("ending").textContent).toMatch(/Answered by you\s*Answer: Staging\s*Yours: Production/);
      expect(part("unsent").textContent).toBe(LOST);
    }
  });

  it("asks again when the reply was lost first, and the alert ended after", async () => {
    const alert = single();
    call.mockRejectedValueOnce(new Error("The connection dropped."));
    await open([alert]);
    choose();
    await vi.waitFor(() => expect(part("unsent").hidden).toBe(false));
    listen();
    await writeAlerts(deviceId, [answered(alert, true, production).alert]);
    await vi.waitFor(() => expect(slot.hidden).toBe(true));
    call.mockResolvedValue(answered(alert, true, production));
    await resumeAlertWrites(deviceId);
    expect(operations()[1]).toBe(operations()[0]);
    expect(alertDrafts(deviceId)).toEqual({});
    expect(said.join()).not.toMatch(/n[o']t sent/);
  });

  it("leaves a failed answer to the reader while its alert is open", async () => {
    call.mockRejectedValueOnce(new Error("The connection dropped."));
    await open([single()]);
    choose();
    await vi.waitFor(() => expect(part("unsent").hidden).toBe(false));
    await resumeAlertWrites(deviceId);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("keeps words written after an answer that did arrive", async () => {
    const alert = free();
    const alpha = answered(alert, true, { by: { kind: "user" }, at: minute(50), text: "Alpha" });
    call.mockRejectedValueOnce(new Error("The connection dropped."));
    await open([alert]);
    write("Alpha");
    part("send").click();
    await vi.waitFor(() => expect(part("unsent").hidden).toBe(false));
    write("Beta");
    await writeAlerts(deviceId, [alpha.alert]);
    call.mockResolvedValue(alpha);
    await resumeAlertWrites(deviceId);
    await vi.waitFor(() => expect(part("ending")?.textContent).toMatch(/Answer: Alpha\s*Yours: Beta/));
    expect(part("unsent").textContent).toBe(LOST);
  });

  it("shows someone else's answer once the reply says ours came second", async () => {
    const alert = single();
    const other = { by: { kind: "agent", agent_id: "agent-2" }, at: minute(45), option_ids: ["o1"] };
    const hold = await sendHeld(alert, choose);
    await writeAlerts(deviceId, [answered(alert, false, other).alert]);
    await quiet();
    expect(slot.hidden).toBe(true);
    hold.resolve(answered(alert, false, other));
    await vi.waitFor(() => expect(slot.hidden).toBe(false));
    expect(part("ending").textContent).toMatch(/Answered by Release manager\s*Answer: Staging\s*Yours: Production/);
    expect(part("unsent").textContent).toBe(LOST);
    expect(await pending()).toEqual({});
  });

  it("says so when the bridge refuses the answer outright", async () => {
    const alert = single();
    const hold = await sendHeld(alert, choose);
    await writeAlerts(deviceId, [answered(alert, false, staging).alert]);
    hold.reject(Object.assign(new Error("No such option."), { bridgeRefusal: true, error_code: "invalid_params" }));
    await vi.waitFor(() => expect(slot.hidden).toBe(false));
    expect(part("ending").textContent).toContain("Yours: Production");
    expect(part("unsent").textContent).toBe(LOST);
    expect(await pending()).toEqual({});
    await resumeAlertWrites(deviceId);
    expect(call).toHaveBeenCalledTimes(1);
  });
});

describe("moving between alerts", () => {
  it("keeps every half-written answer", async () => {
    await open([single(), multi(), free()]);
    option("Production").click();
    next();
    option("Staging").click();
    write("With care");
    next();
    write("Alpha");
    next();
    expect(option("Production").checked).toBe(true);
    next();
    expect(option("Staging").checked).toBe(true);
    expect(part("words").value).toBe("With care");
    next();
    expect(part("words").value).toBe("Alpha");
  });

  it("stays put and leaves the reply box alone when another alert arrives", async () => {
    await open([update()]);
    document.querySelector("#reply").focus();
    await writeAlerts(deviceId, [single()]);
    await vi.waitFor(() => expect(part("position").textContent).toBe("2 of 2"));
    expect(text()).toBe("It is live.");
    expect(document.activeElement.id).toBe("reply");
  });

  it("stands on the alert Needs you opened", async () => {
    await open([single(), free()]);
    wantAlert(deviceId, "al-free");
    expect(text()).toBe("What name?");
  });
});

describe("an alert that agents passed up", () => {
  const surfaced = [{ agent_id: "agent-2", name: "Old name", note: "The <b>release</b> waits.", at: minute(31) },
    { agent_id: "agent-3", name: "Site lead", at: minute(32) }, { agent_id: "agent-4", name: "Owner", note: "Agreed.", at: minute(33) }];
  const notes = () => [...part("notes").querySelectorAll("p")].map((note) => note.textContent.replace(/\s+/g, " ").trim());

  it("shows each note under the question in its agent's name, as text", async () => {
    await open([single({ surfaced }), free()]);
    expect(text()).toBe("Where to?");
    expect(part("text").nextElementSibling).toBe(part("notes"));
    expect(notes()).toEqual(["Note from Release manager: The <b>release</b> waits.", "Note from Owner: Agreed."]);
    next();
    expect(part("notes").hidden).toBe(true);
    expect(notes()).toEqual([]);
  });

  it("is answered like any other", async () => {
    call.mockResolvedValue(answered(single({ surfaced })));
    await open([single({ surfaced })]);
    option("Staging").click();
    part("send").click();
    await vi.waitFor(() => expect(sent()).toEqual([["alerts.answer", { alert_id: "al-single", option_ids: ["o1"] }]]));
  });
});

describe("which alerts belong here", () => {
  const withAgent = { holder: { kind: "agent", agent_id: "agent-2" } };
  const settled = () => new Promise((resolve) => setTimeout(resolve, 30));

  it.each([
    ["the agent it was raised by", AGENT, {}],
    ["the task it was raised on", TASK, { source: { kind: "task", task_id: "task-1", number: 12 }, place: { project_id: "proj-1", task_ids: ["task-1"] } }],
  ])("hides an agent's alert on %s until the user holds it", async (_name, place, fields) => {
    const alert = free({ ...withAgent, ...fields });
    await open([alert], { place, shows: false });
    await settled();
    expect(slot.hidden).toBe(true);
    await writeAlerts(deviceId, [{ ...alert, revision: alert.revision + 1, holder: { kind: "user" } }]);
    await vi.waitFor(() => expect(slot.hidden).toBe(false));
    expect(part("title").textContent).toBe("Question");
    expect(part("custom").hidden).toBe(false);
    expect(part("words").hidden).toBe(true);
  });

  it("leaves with an alert that moves to an agent, keeping what was typed for when it returns", async () => {
    const alert = free();
    await open([alert]);
    write("Half an answer");
    await writeAlerts(deviceId, [{ ...alert, revision: alert.revision + 1, ...withAgent }]);
    await vi.waitFor(() => expect(slot.hidden).toBe(true));
    await writeAlerts(deviceId, [{ ...alert, revision: alert.revision + 2 }]);
    await vi.waitFor(() => expect(slot.hidden).toBe(false));
    expect(part("words").value).toBe("Half an answer");
  });

  it("places the task link beside the mark in the agent chat", async () => {
    const original = listed("al-42");
    const alert = { ...original, source: { ...original.source, number: 612 } };
    await open([alert, update()]);
    const link = part("source");
    expect(part("steps").hidden).toBe(false);
    expect(part("go").hidden).toBe(true);
    expect(link.hidden).toBe(false);
    expect(link.textContent).toBe("On #612");
    expect(link.title).toBe(alert.title);
    expect(link.hash).toContain(`/tasks/${alert.source.task_id}/c/${alert.source.comment_id}`);
    expect(JSON.parse(link.dataset.landsOn)).toEqual({
      deviceId,
      target: { kind: "task", id: alert.source.task_id, commentId: alert.source.comment_id },
    });
    expect(link.closest(".alert-card-actions")).toContain(part("mark"));
  });

  it("links to the task when the alert has no comment", async () => {
    const alert = listed("al-42");
    delete alert.source.comment_id;
    await open([alert]);
    const link = part("source");
    expect(link.hidden).toBe(false);
    expect(link.hash.endsWith(`/tasks/${alert.source.task_id}`)).toBe(true);
    expect(link.dataset.landsOn || "").toBe("");
    expect(part("go").hidden).toBe(true);
  });

  it("keeps another agent's and another task's alerts out", async () => {
    await open([free()], { place: AGENT });
    panel.show(slot, TASK);
    expect(slot.hidden).toBe(true);
    panel.show(slot, { kind: "agent", agentId: "agent-9" });
    expect(slot.hidden).toBe(true);
  });

  it("stays away on a bridge without alerts", async () => {
    await open([free()], { supported: false });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(slot.hidden).toBe(true);
  });

  // A surface looks for its composer's field by tag, and must find only that one.
  it("draws nothing at all before the first alert, or after the last", async () => {
    await open([]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(slot.childElementCount).toBe(0);

    await writeAlerts(deviceId, [free()]);
    await vi.waitFor(() => expect(text()).toBe("What name?"));
    await writeAlerts(deviceId, [answered(free()).alert]);
    await vi.waitFor(() => expect(slot.hidden).toBe(true));
    expect(slot.childElementCount).toBe(0);

    await writeAlerts(deviceId, [update()]);
    await vi.waitFor(() => expect(text()).toBe("It is live."));
  });

  it("writes an alert's words as text", async () => {
    await open([free({ text: "<img src=x onerror=alert(1)>" })]);
    expect(slot.querySelector("img")).toBeNull();
    expect(text()).toBe("<img src=x onerror=alert(1)>");
  });

  it("draws an alert's markdown", async () => {
    await open([free({ text: "**Zech: a check.** See [the page](https://example.com/a) and `npm test`" })]);
    expect(part("text").querySelector("strong").textContent).toBe("Zech: a check.");
    expect(part("text").querySelector("a").getAttribute("href")).toBe("https://example.com/a");
    expect(part("text").querySelector("code").textContent).toBe("npm test");
    expect(text()).not.toContain("*");
  });

  it("ends words the bridge cut at a whole word, with its bold closed", async () => {
    await open([free({ text: `**Zech:** ${"word ".repeat(40)}`.slice(0, 183) + " **so it is tes**".slice(0, 17) })]);
    expect(text().endsWith("so it is…")).toBe(true);
    expect(text()).not.toContain("*");
  });

  it("wears its alert's kind, so the card's edge can say it", async () => {
    await open([free(), update()]);
    expect([slot.classList.contains("is-ask"), slot.classList.contains("is-update")]).toEqual([true, false]);
    next();
    expect([slot.classList.contains("is-ask"), slot.classList.contains("is-update")]).toEqual([false, true]);
  });
});
