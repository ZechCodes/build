/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import answerFixture from "../../fixtures/api/v1/alerts.answer.json";
import { normalizeError } from "../src/core/bridgeApi/index.js";
import { alertOf, alertsGreeting, bridgeAnswering, deferred, listed } from "./alertsFixture.js";
import { sessionAnswering } from "./deviceSessionFixture.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const { dispatchChangeEvent, greetBridge, resetChangeEvents } = await import("../src/core/changeEvents.js");
const contexts = await import("../src/core/deviceContexts.js");
const cache = await import("../src/core/alertCache.js");
const drafts = await import("../src/core/alertDrafts.js");
const actions = await import("../src/core/alertActions.js");
const store = await import("../src/core/alertStore.js");
const bubbles = await import("../src/core/attentionBubble.js");
const { startAlertSync } = await import("../src/core/alertSync.js");
const { writeCached } = await import("../src/core/localCache.js");
const { tasksAddress, tasksRecord } = await import("../src/core/trackerCache.js");

let device = 0;
let deviceId;
let stop;
const page = (alerts, revision, next_cursor = null) => ({ alerts, revision, next_cursor });
const openIds = async () => {
  await store.loadAlerts([deviceId]);
  return store.openAlertsOn(deviceId).map(({ id }) => id).sort();
};
const push = (event) => dispatchChangeEvent({ type: "alerts.changed", truncated: false, ...event }, deviceId);

/** The device's session and greeting, answering with `answers`. */
async function connect(answers, greeting = alertsGreeting()) {
  const call = bridgeAnswering({ "session.hello": () => greeting, ...answers });
  const bridge = { call };
  const context = contexts.adoptDeviceSession(sessionAnswering(bridge, deviceId));
  await greetBridge(call, { deviceId, install(selection) {
    const adapter = selection.create(call);
    contexts.adoptBridgeSelection(context, selection, adapter);
    return adapter;
  } });
  return call;
}

beforeEach(() => {
  deviceId = `dev-alerts-${++device}`;
  stop = startAlertSync();
});
afterEach(() => { stop(); resetChangeEvents(); vi.restoreAllMocks(); });

describe("listing on greeting", () => {
  it("follows the cursor to the last page and paints from the cache", async () => {
    const first = alertOf({ id: "first" }), second = alertOf({ id: "second" });
    const call = await connect({ "alerts.list": ({ cursor }) => (cursor ? page([second], 90) : page([first], 80, "more")) });
    await vi.waitFor(async () => expect(await openIds()).toEqual(["first", "second"]));
    expect(call).toHaveBeenCalledWith("alerts.list", { cursor: "more", limit: 200 });
    expect(store.keepsAlerts(deviceId)).toBe(true);
    expect((await cache.readAlertRecord(deviceId)).revision).toBe(80);
  });

  it("asks nothing of a bridge without alerts and says so in the cache", async () => {
    const call = await connect({}, alertsGreeting({ capabilities: ["tasks"] }));
    await store.loadAlerts([deviceId]);
    expect(store.keepsAlerts(deviceId)).toBe(false);
    expect(call).not.toHaveBeenCalledWith("alerts.list", expect.anything());
  });

  it("keeps what a push brought while the pages loaded", async () => {
    const hold = deferred();
    const stale = alertOf({ id: "answered-meanwhile", revision: 10 });
    await connect({ "alerts.list": () => hold.promise });
    push({ project_id: "proj-1", revision: 21, alerts: [{ ...stale, revision: 21, state: "answered" }, alertOf({ id: "raised", revision: 22 })] });
    await vi.waitFor(async () => expect(await openIds()).toEqual(["raised"]));
    hold.resolve(page([stale], 20));
    await vi.waitFor(async () => expect((await cache.readAlertRecord(deviceId)).revision).toBe(20));
    expect(await openIds()).toEqual(["raised"]);
  });
});

describe("an alert that ended while this page could not hear it", () => {
  const answered = () => alertOf({ id: "answered-elsewhere", revision: 10 });
  afterEach(() => vi.useRealTimers());

  it("repairs missed alerts on return without waiting for another greeting", async () => {
    let current = page([answered()], 10);
    const call = await connect({ "alerts.list": () => current });
    await vi.waitFor(async () => expect(await openIds()).toEqual(["answered-elsewhere"]));
    current = page([alertOf({ id: "new", revision: 11 })], 11);
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(async () => expect(await openIds()).toEqual(["new"]));
    stop();
    document.dispatchEvent(new Event("visibilitychange"));
    expect(call.mock.calls.filter(([method]) => method === "alerts.list")).toHaveLength(2);
  });

  it("goes once the bridge can be read, however many tries that takes", async () => {
    await cache.writeAlerts(deviceId, [answered()]);
    expect(await openIds()).toEqual(["answered-elsewhere"]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let refusals = 6;
    const call = await connect({ "alerts.list": () => { if (refusals-- > 0) throw new Error("busy"); return page([], 30); } });
    const reads = () => call.mock.calls.filter(([method]) => method === "alerts.list").length;
    for (let turn = 0; turn < 40 && reads() < 7; turn += 1) await vi.advanceTimersByTimeAsync(20_000);
    expect(reads()).toBe(7);
    vi.useRealTimers();
    await vi.waitFor(async () => expect(await openIds()).toEqual([]));
  });

  it("goes with a bridge that keeps none, and is listed again when one does", async () => {
    const kept = answered();
    await cache.rememberAlertSupport(deviceId, { alerts: { v1: true } });
    await cache.writeOpenAlerts(deviceId, { alerts: [kept], revision: 20 });
    await connect({}, alertsGreeting({ capabilities: ["tasks"] }));
    await vi.waitFor(async () => expect(await openIds()).toEqual([]));
    await connect({ "alerts.list": () => page([kept], 12) });
    await vi.waitFor(async () => expect(await openIds()).toEqual(["answered-elsewhere"]));
  });
});

describe("alerts.changed", () => {
  it("lists the project again when the push was cut short", async () => {
    const other = alertOf({ id: "other", revision: 5, place: { project_id: "proj-2" } });
    const old = alertOf({ id: "old", revision: 6 });
    const fresh = alertOf({ id: "fresh", revision: 40 });
    const call = await connect({ "alerts.list": ({ project_id }) => (project_id ? page([fresh], 41) : page([other, old], 10)) });
    await vi.waitFor(async () => expect(await openIds()).toEqual(["old", "other"]));
    push({ project_id: "proj-1", revision: 41, alerts: [], truncated: true });
    await vi.waitFor(async () => expect(await openIds()).toEqual(["fresh", "other"]));
    expect(call).toHaveBeenCalledWith("alerts.list", { project_id: "proj-1", limit: 200 });
  });
});

describe("answering", () => {
  const ask = () => listed("al-41");
  const chosen = { option_ids: ["option-1"] };
  const reply = (fields = {}) => ({ alert: { ...ask(), revision: 421, state: "answered", resolution: { by: { kind: "user" }, at: "2026-12-23T09:44:00Z" } }, applied: true, ...fields });

  async function connected(answer) {
    const call = await connect({ "alerts.list": () => page([ask()], 418), "alerts.answer": answer });
    await vi.waitFor(async () => expect(await openIds()).toEqual(["al-41"]));
    return call;
  }

  it("goes at once and forgets the draft when it is applied", async () => {
    const hold = deferred();
    await connected(() => hold.promise);
    await drafts.editAlertDraft(deviceId, "al-41", { optionIds: ["option-1"], text: "" });
    const answering = actions.answerAlert(deviceId, "al-41", chosen);
    await vi.waitFor(async () => expect(await openIds()).toEqual([]));
    expect(drafts.alertDraft(deviceId, "al-41").optionIds).toEqual(["option-1"]);
    hold.resolve(reply());
    expect(await answering).toBe(true);
    expect(drafts.alertDraft(deviceId, "al-41").optionIds).toEqual([]);
    expect(await openIds()).toEqual([]);
  });

  it("comes back with the draft, marked unsent, and repeats the same operation", async () => {
    let fails = true;
    const call = await connected(() => { if (fails) throw new Error("The connection dropped."); return reply(); });
    await drafts.editAlertDraft(deviceId, "al-41", { optionIds: ["option-1"], text: "half" });
    expect(await actions.answerAlert(deviceId, "al-41", chosen)).toBe(false);
    await vi.waitFor(async () => expect(await openIds()).toEqual(["al-41"]));
    expect(drafts.alertDraft(deviceId, "al-41")).toMatchObject({ text: "half", unsent: { verb: "answer" } });
    fails = false;
    expect(await actions.answerAlert(deviceId, "al-41", chosen)).toBe(true);
    const sent = call.mock.calls.filter(([method]) => method === "alerts.answer").map(([, params]) => params.operation_id);
    expect(sent[0]).toBe(sent[1]);
  });

  it("sends a new operation after the bridge refused one, and asks nothing about the refused one again", async () => {
    // As a device's session throws it: the adapter wraps what the bridge said.
    const refused = () => { throw normalizeError(Object.assign(new Error("No such option."), { bridgeRefusal: true, error_code: "invalid_params" })); };
    const call = await connected(refused);
    expect(await actions.answerAlert(deviceId, "al-41", chosen)).toBe(false);
    expect(drafts.alertDraft(deviceId, "al-41")).toMatchObject({ unsent: { verb: "answer" } });
    expect(drafts.alertDraft(deviceId, "al-41").retry).toBeUndefined();
    await actions.answerAlert(deviceId, "al-41", chosen);
    const sent = call.mock.calls.filter(([method]) => method === "alerts.answer").map(([, params]) => params.operation_id);
    expect(new Set(sent).size).toBe(2);
  });

  it("uses a new operation for a changed answer", async () => {
    const call = await connected(() => { throw new Error("no"); });
    await actions.answerAlert(deviceId, "al-41", chosen);
    await actions.answerAlert(deviceId, "al-41", { text: "Different" });
    const sent = call.mock.calls.filter(([method]) => method === "alerts.answer").map(([, params]) => params.operation_id);
    expect(new Set(sent).size).toBe(2);
  });

  it("keeps the draft and the standing resolution when another device was first", async () => {
    await connected(() => reply({ applied: false, alert: { ...ask(), revision: 422, state: "answered", resolution: answerFixture.examples[0].result.alert.resolution } }));
    await drafts.editAlertDraft(deviceId, "al-41", { optionIds: [], text: "Mine" });
    await actions.answerAlert(deviceId, "al-41", { text: "Mine" });
    await vi.waitFor(() => expect(store.heldAlert(deviceId, "al-41").state).toBe("answered"));
    expect(await openIds()).toEqual([]);
    expect(drafts.alertDraft(deviceId, "al-41")).toMatchObject({ text: "Mine", settled: true });
    expect(store.heldAlert(deviceId, "al-41").resolution.by.kind).toBe("agent");
  });

  it("sends again what a closed page left on its way", async () => {
    await cache.writeAlerts(deviceId, [ask()]);
    await cache.startResolving(deviceId, "al-41", { verb: "answer", answer: chosen, operationId: "op-left", sent: "x" });
    const call = await connect({ "alerts.list": () => page([ask()], 418), "alerts.answer": () => reply() });
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("alerts.answer", { alert_id: "al-41", ...chosen, operation_id: "op-left" }));
    await vi.waitFor(async () => expect((await cache.readAlertRecord(deviceId)).alerts["al-41"].state).toBe("answered"));
  });
});

describe("a page reopened after the push that ended its alert", () => {
  const ask = () => listed("al-41");
  const chosen = { option_ids: ["option-1"] };
  const waiting = { verb: "answer", answer: chosen, operationId: "op-left", sent: "x" };
  const ended = (by = { kind: "user" }) => ({ ...ask(), revision: 421, state: "answered", resolution: { by, at: "2026-12-23T09:44:00Z" } });

  async function closedAfter(...stored) {
    await cache.writeAlerts(deviceId, [ask()]);
    await drafts.editAlertDraft(deviceId, "al-41", { optionIds: ["option-1"], text: "" });
    await cache.startResolving(deviceId, "al-41", waiting);
    await cache.writeAlerts(deviceId, stored);
  }
  const reopen = async (applied, alert = ended()) => {
    const call = await connect({ "alerts.list": () => page([], 430), "alerts.answer": () => ({ applied, alert }) });
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("alerts.answer", { alert_id: "al-41", ...chosen, operation_id: "op-left" }));
    await vi.waitFor(async () => expect((await cache.readAlertRecord(deviceId)).pending).toEqual({}));
  };

  it.each([["the push", () => [ended()]], ["neither push nor reply", () => []]])("drops the draft when its own answer stood, having heard %s", async (_name, stored) => {
    await closedAfter(...stored());
    await reopen(true);
    expect(drafts.alertDrafts(deviceId)).toEqual({});
  });

  it("keeps the draft beside the standing answer when another was first", async () => {
    const other = ended({ kind: "agent", agent_id: "agent-2" });
    await closedAfter(other);
    await reopen(false, other);
    expect(drafts.alertDraft(deviceId, "al-41")).toMatchObject({ optionIds: ["option-1"], settled: true });
    expect((await cache.readAlertRecord(deviceId)).alerts["al-41"].resolution.by.kind).toBe("agent");
  });

  it("asks again on the same connection when the push follows a lost reply", async () => {
    let lost = true;
    const call = await connect({ "alerts.list": () => page([ask()], 418),
      "alerts.answer": () => { if (lost) throw new Error("timed out"); return { applied: true, alert: ended() }; } });
    await vi.waitFor(async () => expect(await openIds()).toEqual(["al-41"]));
    await drafts.editAlertDraft(deviceId, "al-41", { optionIds: ["option-1"], text: "" });
    await actions.answerAlert(deviceId, "al-41", chosen);
    lost = false;
    push({ project_id: "proj-1", revision: 421, alerts: [ended()] });
    await vi.waitFor(() => expect(drafts.alertDrafts(deviceId)).toEqual({}));
    const sent = call.mock.calls.filter(([method]) => method === "alerts.answer").map(([, params]) => params.operation_id);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]);
  });
});

describe("a place whose level was never cached", () => {
  const onTask = (id = "task-far") => alertOf({ source: { kind: "task", task_id: id, comment_id: "tc-1" },
    place: { project_id: "proj-1", task_ids: [id] } });
  const detail = (level) => ({ task: { id: "task-far", project_id: "proj-1", number: 9, title: "Far", body: "", status: "todo", level,
    watched: level === "messages", secrets: [], attachments: [] }, timeline: [] });
  const asks = () => bubbles.alertsOnDevices([deviceId]).asks;
  beforeEach(() => store.loadAlerts([deviceId]));
  const reads = (call, method) => call.mock.calls.filter(([name]) => name === method).length;

  it("counts until the muted task's level is read, then leaves the bubbles", async () => {
    const hold = deferred();
    const call = await connect({ "alerts.list": () => page([onTask()], 20), "tasks.secretDetail": () => hold.promise });
    await vi.waitFor(() => expect(reads(call, "tasks.secretDetail")).toBe(1));
    await vi.waitFor(() => expect(asks()).toBe(1));
    hold.resolve(detail("muted"));
    await vi.waitFor(() => expect(asks()).toBe(0));
    expect(store.openAlertsOn(deviceId)).toHaveLength(1);
  });

  it("asks again with the next read of the alerts when the task could not be read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let refused = true;
    const alert = onTask();
    const call = await connect({ "alerts.list": () => page([alert], 20),
      "tasks.secretDetail": () => { if (refused) throw new Error("busy"); return detail("muted"); } });
    await vi.waitFor(() => expect(console.warn).toHaveBeenCalledWith("an alert's level could not be read:", "busy"));
    await vi.waitFor(() => expect(asks()).toBe(1));
    refused = false;
    push({ project_id: "proj-1", revision: 41, alerts: [], truncated: true });
    await vi.waitFor(() => expect(asks()).toBe(0));
    expect(reads(call, "tasks.secretDetail")).toBe(2);
  });

  it("reads nothing when the cache says the level, or an agent holds the alert", async () => {
    await writeCached(tasksAddress(deviceId, "proj-1"), tasksRecord([{ id: "task-far", number: 9, title: "Far", level: "muted" }], []));
    const call = await connect({ "alerts.list": () => page([onTask(), { ...onTask("task-other"), holder: { kind: "agent", agent_id: "owner" } }], 20) });
    await vi.waitFor(async () => expect(await openIds()).toHaveLength(1));
    await new Promise((done) => { setTimeout(done, 20); });
    expect(reads(call, "tasks.secretDetail")).toBe(0);
    expect(asks()).toBe(0);
  });

  it("reads a project agent's level from its project's roster", async () => {
    await writeCached({ deviceId, entityId: "", kind: "projects" }, [{ id: "proj-1", entity_id: "chat-1", name: "One" }]);
    const agent = { id: "agent-far", level: "muted", watched: false };
    const call = await connect({ "agent.list": () => ({ entity_id: "chat-1", pinned_agent_id: null, agents: [agent] }),
      "alerts.list": () => page([alertOf({ source: { kind: "agent", agent_id: "agent-far", message_id: "m-1" }, place: { project_id: "proj-1", agent_id: "agent-far" } })], 20) });
    await vi.waitFor(() => expect(call.mock.calls.some(([method]) => method === "agent.list")).toBe(true));
    await vi.waitFor(() => expect(store.openAlertsOn(deviceId)).toHaveLength(1));
    await vi.waitFor(() => expect(asks()).toBe(0));
  });
});

describe("bubbles", () => {
  it("counts by the bridge's place, asks first, and leaves the owner's out", async () => {
    await cache.writeAlerts(deviceId, ["al-41", "al-40", "al-39"].map(listed));
    await store.loadAlerts([deviceId]);
    const [task, parent] = listed("al-41").place.task_ids;
    expect(bubbles.alertsAt(deviceId, "task", task)).toEqual({ asks: 1, updates: 0 });
    expect(bubbles.alertsAt(deviceId, "task", parent)).toEqual({ asks: 1, updates: 0 });
    expect(bubbles.alertsAt(deviceId, "agent", "agent-1")).toEqual({ asks: 0, updates: 1 });
    expect(bubbles.alertsAt(deviceId, "agent", "agent-2")).toEqual({ asks: 0, updates: 0 });
    expect(bubbles.alertsAt(deviceId, "workspace", "ws-3f2a91c4")).toEqual({ asks: 1, updates: 1 });
    expect(bubbles.alertsAt(deviceId, "project", "proj-1")).toEqual({ asks: 1, updates: 1 });
    expect(bubbles.alertsOnDevices([deviceId])).toEqual({ asks: 1, updates: 1 });
  });

  it("names the highest priority alert alongside the unread count", () => {
    expect(bubbles.bubbleOf({ asks: 2, updates: 1, unread: 5 })).toMatchObject({ mark: "?", number: "5", label: "2 questions, 5 unread" });
    expect(bubbles.bubbleOf({ asks: 0, updates: 1, unread: 5 })).toMatchObject({ mark: "!", number: "5", label: "1 update, 5 unread" });
    expect(bubbles.bubbleOf({ unread: 5 })).toMatchObject({ mark: "5", label: "5 unread" });
    expect(bubbles.bubbleOf({ unread: 0 })).toBe(null);
  });

  it("holds a snoozed source back until the snooze ends, and the panel still shows it", async () => {
    const ask = listed("al-41");
    const task = { id: ask.source.task_id, number: 12, title: "Kanban", status: "todo", snooze: { until: null } };
    await writeCached(tasksAddress(deviceId, "proj-1"), tasksRecord([task], []));
    await cache.writeAlerts(deviceId, [ask]);
    await store.loadAlerts([deviceId]);
    await vi.waitFor(() => expect(store.attentionAlertsOn(deviceId)).toEqual([]));
    expect(await openIds()).toEqual(["al-41"]);
    await writeCached(tasksAddress(deviceId, "proj-1"), tasksRecord([{ ...task, snooze: undefined }], []));
    await vi.waitFor(() => expect(store.attentionAlertsOn(deviceId)).toHaveLength(1));
  });
});

describe("snoozing one alert", () => {
  async function withSnooze(alerts, answers = {}) {
    const greeting = alertsGreeting();
    const capabilities = [...greeting.capabilities, "alerts.snooze", "alerts.unsnooze"];
    const call = await connect({ "alerts.list": () => page(alerts, 10), ...answers }, { ...greeting, capabilities });
    await vi.waitFor(async () => expect(await openIds()).toHaveLength(alerts.length));
    return call;
  }

  it("keeps the question open and restores every count at the deadline without a push", async () => {
    const end = Date.now() + 60_000;
    const ask = alertOf({ snooze: { until: new Date(end).toISOString() } });
    const update = alertOf({ kind: "update" });
    await withSnooze([ask, update]);
    const counts = () => bubbles.alertsOnDevices([deviceId]);
    expect(counts()).toEqual({ asks: 0, updates: 1 });
    expect(store.attentionAlertsOn(deviceId)).toEqual([update]);
    const { needsYouAlerts } = await import("../src/core/needsYouAlerts.js");
    const project = { projectId: "proj-1" };
    expect(needsYouAlerts(deviceId, project)).toEqual([update]);
    const { appIconCount } = await import("../src/core/appIconBadge.js");
    const badge = () => appIconCount({ deviceIds: [deviceId], rows: [], totalUnread: 0 });
    expect(badge()).toBe(1);
    const now = vi.spyOn(Date, "now").mockReturnValue(end);
    try {
      window.dispatchEvent(new Event("pageshow"));
      await vi.waitFor(() => expect(counts()).toEqual({ asks: 1, updates: 1 }));
      expect(needsYouAlerts(deviceId, project)).toEqual([ask, update]);
      expect(badge()).toBe(2);
    } finally { now.mockRestore(); }
  });

  it("shows the pick immediately, rolls back a refusal and never rolls back a newer push", async () => {
    const ask = alertOf();
    const waits = [deferred(), deferred()];
    const queue = [...waits];
    const call = await withSnooze([ask], { "alerts.snooze": () => queue.shift().promise });
    const { snoozeAlert, canSnoozeAlert } = await import("../src/core/alertSnooze.js");
    expect(canSnoozeAlert(deviceId)).toBe(true);
    const send = () => snoozeAlert(deviceId, ask.id, null);
    const first = send();
    expect(store.bubbleAlertsOn(deviceId)).toEqual([]);
    expect(store.currentAlert(deviceId, ask).snooze).toEqual({ until: null });
    waits[0].reject(new Error("Refused"));
    await first;
    expect(call).toHaveBeenCalledWith("alerts.snooze", { alert_id: ask.id, until: null });
    expect(store.bubbleAlertsOn(deviceId)).toEqual([ask]);
    const second = send();
    const ended = { ...ask, state: "cleared", revision: ask.revision + 3 };
    push({ project_id: "proj-1", alerts: [ended] });
    await vi.waitFor(async () => expect(await openIds()).toEqual([]));
    waits[1].reject(new Error("Already cleared"));
    await second;
    expect(store.currentAlert(deviceId, ask)).toEqual(ended);
  });

  it("uses the cached snooze when a message omits it at the same revision", async () => {
    const message = alertOf();
    await withSnooze([{ ...message, snooze: { until: null } }]);
    expect(store.currentAlert(deviceId, message).snooze).toEqual({ until: null });
  });

  it("immediately unsnoozes the whole chat and restores it if refused", async () => {
    const row = { kind: "branch", run_id: "run-1", agents: [{ id: "agent-1", level: "messages", snooze: { until: null } }] };
    await writeCached({ deviceId, entityId: "run-1", kind: "row" }, row);
    const hold = deferred();
    const alert = alertOf();
    const call = await withSnooze([alert], { "conversation.unsnooze": () => hold.promise });
    const { unsnoozeAlertSource } = await import("../src/core/alertSnooze.js");
    await vi.waitFor(() => expect(store.alertSnoozes(deviceId, alert)[0]?.kind).toBe("agent"));
    const sent = unsnoozeAlertSource(deviceId, store.alertSnoozes(deviceId, alert)[0]);
    expect(store.attentionAlertsOn(deviceId)).toEqual([alert]);
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("conversation.unsnooze", { entity_id: "run-1", agent_id: "agent-1" }));
    hold.reject(new Error("Refused"));
    await sent;
    expect(store.attentionAlertsOn(deviceId)).toEqual([]);
  });

  it("keeps source and alert snoozes independent and remembers a bridge downgrade", async () => {
    const task = { id: "t", number: 9, title: "Plan", level: "messages", snooze: { until: null } };
    await writeCached(tasksAddress(deviceId, "proj-1"), tasksRecord([task], []));
    const alert = alertOf({ source: { kind: "task", task_id: task.id, number: task.number },
      place: { project_id: "proj-1", task_ids: [task.id] } });
    const quiet = { ...alert, revision: alert.revision + 1, snooze: { until: null } };
    const call = await withSnooze([quiet], { "alerts.unsnooze": () => ({ alert: { ...alert, revision: quiet.revision + 1 } }) });
    const { unsnoozeAlertSource, canSnoozeAlert } = await import("../src/core/alertSnooze.js");
    const sources = () => store.alertSnoozes(deviceId, store.openAlertsOn(deviceId)[0]);
    await vi.waitFor(() => expect(sources().map(({ kind }) => kind)).toEqual(["alert", "task"]));
    await unsnoozeAlertSource(deviceId, sources()[0]);
    expect(call).toHaveBeenCalledWith("alerts.unsnooze", { alert_id: alert.id });
    await vi.waitFor(() => expect(sources().map(({ kind }) => kind)).toEqual(["task"]));
    expect(store.bubbleAlertsOn(deviceId)).toEqual([]);
    await cache.rememberAlertSupport(deviceId, { alerts: { v1: true } });
    await vi.waitFor(() => expect(canSnoozeAlert(deviceId)).toBe(false));
  });
});
