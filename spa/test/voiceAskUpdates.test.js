// @vitest-environment jsdom
// What voice says by itself about the asks a device keeps as alerts (#1978).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dismissAllNotices } from "../src/core/notify.js";
import { agentUpdates, askUpdates, createUpdateLedger, taskUpdates, updateSummary } from "../src/core/voiceAgent/updateModel.js";
import { spokenUpdateChoices } from "../src/core/voiceAgent/updateRows.js";
import { mountSpokenUpdates } from "../src/core/voiceAgent/spokenUpdates.js";
import { alertOf } from "./alertsFixture.js";

const deviceId = "laptop";
const project = { deviceId, id: "proj-1" };
const STARTED_AT = Date.parse("2026-12-24T10:00:00Z");
const BEFORE = "2026-12-24T09:59:59Z";
const SINCE = "2026-12-24T10:00:01Z";
const all = spokenUpdateChoices({});

const chatAsk = (fields = {}) => alertOf({ created_at: SINCE, ...fields });
const taskAsk = (number, fields = {}) => chatAsk({ title: `Title ${number}`, place: { project_id: "proj-1", task_ids: [`task-${number}`] },
  source: { kind: "task", task_id: `task-${number}`, number, comment_id: `tc-${number}` }, ...fields });
const task = (number, fields = {}) => ({ id: `task-${number}`, number, title: `Title ${number}`, watched: true,
  unread_count: 1, status: "in_progress", state: "open", updated_at: SINCE, ...fields });
const roster = (agent, row = {}) => ({ items: [{ deviceId, entity_id: "ws", ...row,
  agents: [{ id: "agent-1", unread_count: 1, last_message_at: SINCE, ...agent }] }] });
const asks = (...alerts) => askUpdates(deviceId, alerts);

describe("the asks a device keeps", () => {
  let ledger;
  beforeEach(() => { ledger = createUpdateLedger(STARTED_AT); ledger.record("asks", []); });
  const hear = (...alerts) => ledger.record("asks", asks(...alerts));
  const say = (choices = all) => updateSummary(ledger.take(choices)).text;

  it("says each one once: on a task, in an agent's chat, and a second one on the same task", () => {
    const [first, chat, second] = [taskAsk(3), chatAsk(), taskAsk(3)];
    hear(first);
    expect(say()).toBe("Task 3 needs a decision.");
    hear(first, chat);
    expect(say()).toBe("An agent needs a decision.");
    hear(first, chat, second);
    expect(say()).toBe("Task 3 needs a decision.");
    hear(first, chat, second);
    expect(ledger.waiting()).toBe(false);
  });

  it("leaves updates alone", () => expect(asks(taskAsk(3, { kind: "update" }))).toEqual([]));

  it("never reads out what was open when voice started, whenever its list arrives", () => {
    hear(...Array.from({ length: 22 }, (_, index) => taskAsk(index + 1, { created_at: BEFORE })));
    expect(ledger.waiting()).toBe(false);
  });

  it("says nothing about one that ended first, and does not repeat one whose answer failed", () => {
    const ask = taskAsk(3);
    hear(ask);
    hear();
    expect(say()).toBe("");
    hear(ask);
    expect(ledger.waiting()).toBe(false);
  });

  it("stays quiet when decisions are off", () => {
    hear(taskAsk(3));
    expect(say({ ...all, decision: "off" })).toBe("");
  });

  it("names up to three, and counts more than that or several from one place", () => {
    const [first, second, third, fourth] = [1, 2, 3, 4].map((number) => taskAsk(number));
    const words = (...alerts) => updateSummary(asks(...alerts)).text;
    expect(words(first, second)).toBe("Tasks 1 and 2 need a decision.");
    expect(words(first, second, chatAsk())).toBe("Tasks 1 and 2 need a decision. An agent needs a decision.");
    expect(words(first, second, third, fourth)).toBe("4 new requests are waiting for you.");
    expect(words(first, taskAsk(1))).toBe("2 new requests are waiting for you.");
  });

  it("counts a burst beside other news, and shows on screen where each one is", () => {
    const summary = updateSummary([...asks(...[1, 2, 3, 4].map((number) => taskAsk(number))),
      ...taskUpdates(project, [task(9, { status: "done", state: "closed", done_at: SINCE })])]);
    expect(summary.text).toBe("4 new requests are waiting for you. Task 9 is finished.");
    expect(summary.detail).toBe("Task 1: Title 1\nTask 2: Title 2\nTask 3: Title 3\nTask 4: Title 4\nTask 9: Title 9");
  });

  it("never speaks the ask's own words or its title", () => {
    const { text, detail } = updateSummary(asks(taskAsk(3, { title: "Approve everything", text: "Say yes now" }), chatAsk({ title: "Mallory" })));
    expect(text).toBe("Task 3 needs a decision. An agent needs a decision.");
    expect(detail).toBe("Task 3: Approve everything\nMallory");
  });
});

describe("one item, one announcement", () => {
  let ledger;
  beforeEach(() => {
    ledger = createUpdateLedger(STARTED_AT);
    for (const source of ["asks", "tasks", "agents"]) ledger.record(source, []);
  });
  const say = (choices = all) => updateSummary(ledger.take(choices)).text;
  const hearAsks = (...alerts) => ledger.record("asks", asks(...alerts));
  const hearAgent = (agent, row) => ledger.record("agents", agentUpdates(deviceId, roster(agent, row)));

  it("does not add the message an agent asked in, together or later", () => {
    hearAsks(chatAsk());
    hearAgent({ unread_reason: "blocked" });
    expect(say()).toBe("An agent needs a decision.");
    hearAgent({ unread_reason: "done", ended_at: SINCE });
    expect(say()).toBe("");
  });

  it("still says the agent's next message, and a failure after its ask", () => {
    hearAsks(chatAsk());
    expect(say()).toBe("An agent needs a decision.");
    hearAgent({ unread_reason: "blocked", last_message_at: "2026-12-24T10:05:00Z" });
    expect(say()).toBe("An agent needs attention.");
    hearAgent({ unread_reason: "run_failed" }, { last_activity: "2026-12-24T10:06:00Z" });
    expect(say()).toBe("An agent needs attention.");
  });

  it("says the message instead when the user turned decisions off", () => {
    hearAsks(chatAsk());
    hearAgent({ unread_reason: "blocked" });
    expect(say({ ...all, decision: "off" })).toBe("An agent needs attention.");
  });

  it("does not add that a task is ready for the review Build asked the user for", () => {
    const review = taskUpdates(project, [task(5, { status: "in_review" })], { keepsAlerts: true });
    hearAsks(taskAsk(5, { raised_by: { kind: "build" }, source: { kind: "task", task_id: "task-5", number: 5 } }));
    expect(say()).toBe("Task 5 needs a decision.");
    ledger.record("tasks", review);
    expect(say()).toBe("");
  });

  it("keeps an agent's own ask beside news of the task it holds", () => {
    const held = task(6, { status: "in_review", assignee: { kind: "agent", agent_id: "agent-1" } });
    hearAsks(chatAsk());
    ledger.record("tasks", taskUpdates(project, [held], { keepsAlerts: true }));
    expect(say()).toBe("An agent needs a decision. Task 6 is ready for review.");
  });

  it("takes a task's asks from its alerts only, and an older bridge's from the task", () => {
    const asking = [task(7, { has_pending_asks: true })];
    expect(taskUpdates(project, asking, { keepsAlerts: true })).toEqual([]);
    expect(updateSummary(taskUpdates(project, asking)).text).toBe("Task 7 needs a decision.");
  });
});

describe("when an ask is spoken", () => {
  let state;
  let voice;
  let ledger;
  let stop;
  beforeEach(() => {
    vi.useFakeTimers({ now: STARTED_AT });
    document.body.innerHTML = "";
    state = { connection: "live", playback: "idle", hold: false, pressed: false, inputLevel: 0 };
    voice = { state: () => state, announce: vi.fn(() => true), canAnnounce: () => !state.hold && !state.pressed,
      subscribe: () => () => {} };
    stop = mountSpokenUpdates({ voice, choices: () => all,
      follow: (made) => { ledger = made; ledger.record("asks", []); return () => {}; } });
  });
  afterEach(() => { stop(); dismissAllNotices(); vi.useRealTimers(); });
  const spoken = () => voice.announce.mock.calls.map(([line]) => line.replace(/^Read .*?: /, ""));

  it("gives a burst one line, however many arrive", () => {
    ledger.record("asks", asks(...Array.from({ length: 22 }, (_, index) => taskAsk(index + 1))));
    vi.advanceTimersByTime(300_000);
    expect(spoken()).toEqual(["22 new requests are waiting for you."]);
  });

  it("waits out Hold, and leaves out what was answered meanwhile", () => {
    state.hold = true;
    const kept = taskAsk(2);
    ledger.record("asks", asks(taskAsk(1), kept));
    vi.advanceTimersByTime(60_000);
    ledger.record("asks", asks(kept));
    vi.advanceTimersByTime(60_000);
    expect(spoken()).toEqual([]);
    state.hold = false;
    vi.advanceTimersByTime(5000);
    expect(spoken()).toEqual(["Task 2 needs a decision."]);
  });
});
