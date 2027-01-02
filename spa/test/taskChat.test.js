/** @vitest-environment jsdom */
// The task conversation, mounted (#1665, under #1661): one task's comments and
// its agents' own actions as a chat, with the reply box at the bottom.
//
// It is a second face on the full task page's data, so the cases here hold it
// to the same record, the same verbs and the same draft: a reply is a task
// comment, a read mark is `tasks.read_through`, and a task open in both faces
// has one draft.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

const durable = vi.hoisted(() => ({ owns: false, wake: vi.fn(async () => []), release: vi.fn(), register: vi.fn() }));
vi.mock("../src/core/scopedSyncRuntime.js", () => ({
  lazyViewReadsEnabled: () => false,
  scopedSyncOwns: () => durable.owns,
  wakeScopedSync: (...args) => durable.wake(...args),
}));
vi.mock("../src/core/scopedSyncRegistry.js", () => ({
  registerScopedSync: (...args) => { durable.register(...args); return durable.release; },
  projectSyncScope: (projectId, filters = {}) => ({ kind: "project_tasks", project_id: projectId, filters }),
  taskSyncScope: (taskId) => ({ kind: "task", task_id: taskId }),
}));

import { alertOf } from "./alertsFixture.js";
import { columns, comment as wireComment, event as wireEvent, task as wireTask } from "./trackerWireFixture.js";

let watchers = [];
let carriesWatching = false;
let carriesTimelinePaging = false;
vi.mock("../src/core/changeEvents.js", () => ({
  onBridgeGreeted: () => () => {},
  bridgeCapabilities: () => ({
    changes: { subscriptions: true, kinds: ["tasks"] },
    tasks: { attachments: true, watching: carriesWatching, timelinePaged: carriesTimelinePaging },
  }),
  watchChanges: (registration) => {
    const watcher = { ...registration, disposed: false };
    watchers.push(watcher);
    return { dispose: () => { watcher.disposed = true; } };
  },
}));

const notifyError = vi.fn();
vi.mock("../src/core/notify.js", () => ({ notifyError: (...args) => notifyError(...args) }));
vi.mock("../src/core/deviceReconnect.js", () => ({
  deviceSession: () => null,
  deviceWatch: () => ({ away: () => false, reconnecting: () => false, moved: () => () => {} }),
}));

const PROJECT_KEY = "dev-1|proj-1";
const AGENT = { kind: "agent", agent_id: "agent-1" };
const feed = {
  workspaces: [{ id: "ws-1", workspace_id: "ws-1", name: "wire-facade", projectKey: PROJECT_KEY, entity_id: "run-1" }],
  items: [{ kind: "branch", projectKey: PROJECT_KEY, run_id: "run-1", agents: [{ id: "agent-1", ordinal: 1 }] }],
};

const id = (prefix, number) => `${prefix}-01M37FGQD48628P29BG1A4BB${String(number).padStart(2, "0")}`;
const comment = (number, over = {}) => wireComment({
  id: id("tc", number), task_id: "task-1", created_at: `2026-08-21T10:${String(number).padStart(2, "0")}:00Z`, ...over,
});
const event = (number, over = {}) => wireEvent({
  id: id("te", number), task_id: "task-1", at: `2026-08-21T10:${String(number).padStart(2, "0")}:00Z`, ...over,
});
const task = (over = {}) => wireTask({
  id: "task-1", project_id: "proj-1", number: 1639, title: "Redesign the inbox", status: "in_progress",
  assignee: AGENT, links: { workspace_ids: [], branches: ["build/inbox"], commits: [], conversation_ids: [], parent_task_id: null },
  ...over,
});

const TIMELINE = [
  event(1, { kind: "created", actor: { kind: "user" } }),
  comment(2, { body: "Can the inbox open a task in place?" }),
  event(3, { kind: "moved", actor: AGENT, payload: { from: "backlog", to: "in_progress" } }),
  event(4, { kind: "labelled", actor: AGENT, payload: { added: ["inbox"] }, at: "2026-08-21T10:04:30Z" }),
  comment(5, { author: AGENT, body: "On it." }),
];

let host, call, chat, trackerCache, mountTaskChat, uiState, uiStore;
const onBack = vi.fn();
const onOpenInProject = vi.fn();
let shown = true;

const listed = (method) => call.mock.calls.filter(([name]) => name === method);
const record = (over = {}, timeline = TIMELINE) => ({ task: task(over), timeline });
const writeRecord = (over, timeline) => trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", record(over, timeline));
const field = (root = host) => root.querySelector("[data-task-composer] textarea");
const send = () => host.querySelector("[data-task-chat-send]");
const messages = () => [...host.querySelectorAll(".task-chat-message .task-chat-body")].map((body) => body.textContent.trim());
const type = (input, value) => {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};
const draftAddress = () => uiState.uiAddress({ deviceId: "dev-1", entityId: "task-1", view: "tracker-task", kind: "draft", sub: "proj-1" });
const savedDraft = async () => (await uiStore.readUiRecord(draftAddress()))?.value;

function mount(over = {}, target = host) {
  chat = mountTaskChat(target, {
    deviceId: "dev-1", projectId: "proj-1", projectKey: PROJECT_KEY, taskId: "task-1",
    callRpc: call, feed: () => feed, header: "single", backLabel: "Inbox",
    onBack, onOpenInProject, shown: () => shown, ...over,
  });
  return chat;
}
const deviceModules = async () => ({
  cache: await import("../src/core/localCache.js"),
  devices: await import("../src/devices.js"),
  App: (await import("../src/app.js")).App,
});
const mounted = async (over) => {
  mount(over);
  await vi.waitFor(() => expect(host.querySelector(".task-chat-item")).not.toBeNull());
  return chat;
};

/** A reading area for jsdom: the transcript is 400px tall and each item is a
 *  20px row, 24px apart. Chromium checks the real geometry. */
function mockChatViewport() {
  const nativeRect = Element.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
    const pane = this.closest("[data-task-chat-scroll]");
    if (!pane) return nativeRect.call(this);
    if (pane === this) return new DOMRect(0, 0, 400, 400);
    const row = this.closest(".task-chat-transcript > li");
    if (!row) return nativeRect.call(this);
    const rows = [...row.parentElement.children];
    return new DOMRect(0, 50 + rows.indexOf(row) * 24 - pane.scrollTop, 400, 20);
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get() {
    return this.matches?.("[data-task-chat-scroll]") ? 400 : 0;
  } });
}

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  watchers = [];
  carriesWatching = false;
  carriesTimelinePaging = false;
  durable.owns = false;
  shown = true;
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = '<div id="pane"></div>';
  host = document.querySelector("#pane");
  call = vi.fn((method) => (method === "tasks.get" ? new Promise(() => {}) : Promise.resolve({})));
  trackerCache = await import("../src/core/trackerCache.js");
  uiState = await import("../src/core/localUiState.js");
  uiStore = await import("../src/core/localUiStore.js");
  ({ mountTaskChat } = await import("../src/core/taskChat.js"));
  await trackerCache.writeTasksRecord("dev-1", "proj-1", trackerCache.tasksRecord([task()], columns()));
  await writeRecord();
});

afterEach(() => {
  chat?.dispose();
  chat = null;
  vi.restoreAllMocks();
  delete HTMLElement.prototype.clientHeight;
});

describe("painting", () => {
  it("paints the conversation from the cache before the bridge answers", async () => {
    await mounted();
    expect(host.classList.contains("task-chat")).toBe(true);
    expect(host.querySelector("[data-task-chat-title]").textContent).toBe("Redesign the inbox");
    expect(host.querySelector("[data-task-chat-crumb]").textContent).toContain("#1639");
    expect(host.querySelector("[data-task-chat-identity]").textContent).toContain("build/inbox");
    expect(messages()).toEqual(["Can the inbox open a task in place?", "On it."]);
    expect(field().placeholder).toBe("Reply to task…");
    expect(host.lastElementChild.matches("[data-task-composer]")).toBe(true);
  });

  it("names the task's device in the bar, and follows the account's list as it changes", async () => {
    const { cache, devices, App } = await deviceModules();
    const chip = () => host.querySelector("[data-task-chat-crumb] .chat-head-device");
    const list = (...rows) => cache.writeCached(cache.DEVICES_ADDRESS, rows);
    App.devices = [];
    await mounted({ feed: () => ({ ...feed, projects: [{ projectKey: PROJECT_KEY, name: "Build" }] }) });
    expect(chip()).toBeNull();
    const number = host.querySelector("a.task-chat-crumb-number");
    number.focus();
    await list({ id: "dev-1", name: "Goblin", status: "online" }, { id: "dev-2", name: "Studio", status: "online" });
    await vi.waitFor(() => expect(chip()?.textContent).toBe("Goblin"));
    await list({ id: "dev-1", name: "Workshop", status: "offline" }, { id: "dev-2", name: "Studio", status: "online" });
    await vi.waitFor(() => expect(chip().textContent).toBe("Workshop"));
    await list({ id: "dev-1", name: "Workshop", status: "offline" });
    await vi.waitFor(() => expect(chip()).toBeNull());
    expect(document.activeElement).toBe(number);
    number.click();
    expect(onOpenInProject).toHaveBeenCalledTimes(1);

    chat.dispose();
    await list({ id: "dev-1", name: "Goblin", status: "online" }, { id: "dev-2", name: "Studio", status: "online" });
    await devices.readCachedDevices();
    expect(chip()).toBeNull();
  });

  it("advances speaker and day labels in place when a hidden conversation returns", async () => {
    const at = new Date(2026, 7, 21, 23, 58);
    const now = vi.spyOn(Date, "now").mockReturnValue(at.getTime());
    await writeRecord({}, [comment(2, { created_at: at.toISOString(), body: "Late note." })]);
    await mounted();
    const clock = host.querySelector(".task-chat-transcript time[data-chat-clock]");
    const day = host.querySelector("[data-chat-day]");
    expect(clock.textContent).toBe("Now");
    expect(day.textContent).toBe("Today");
    shown = false;
    chat.visibilityChanged();
    now.mockReturnValue(at.getTime() + 8 * 60_000);
    window.dispatchEvent(new Event("pageshow"));
    expect(clock.textContent).toBe("Now");
    shown = true;
    chat.visibilityChanged();
    expect(clock.isConnected).toBe(true);
    expect(clock.textContent).toBe("8m");
    expect(day.textContent).toBe("Yesterday");
  });

  it("skips transcript work for unrelated feed publications and redraws when an actor changes", async () => {
    const now = new Date(2026, 7, 21, 10, 6).getTime();
    vi.spyOn(Date, "now").mockReturnValue(now);
    let snapshot = feed;
    await mounted({ feed: () => snapshot });
    const row = host.querySelector(".task-chat-message");
    const input = field();
    input.focus();
    const parse = vi.spyOn(Date, "parse");

    for (let index = 0; index < 4; index += 1) {
      snapshot = { ...feed, items: [...feed.items, { projectKey: "other", run_id: `other-${index}` }] };
      chat.feedMoved();
    }

    expect(parse).not.toHaveBeenCalled();
    expect(host.querySelector(".task-chat-message")).toBe(row);
    expect(document.activeElement).toBe(input);

    const [owner] = feed.items;
    snapshot = { ...feed, items: [{ ...owner, agents: [{ ...owner.agents[0], name: "Renamed agent" }] }] };
    chat.feedMoved();
    expect(parse).toHaveBeenCalledTimes(TIMELINE.length);
    expect(host.querySelector(".task-chat-message:last-child .task-actor-name").textContent).toContain("Renamed agent");

    const [renamedOwner] = snapshot.items;
    snapshot = { ...snapshot, items: [{ ...renamedOwner, agents: [{ ...renamedOwner.agents[0], provider: "codex_app_server" }] }] };
    chat.feedMoved();
    expect(host.querySelector(".task-chat-message:last-child .task-avatar.is-harness")).not.toBeNull();
  });

  it("keeps history, hidden replies and backlogs still", async () => {
    await mounted();
    const history = [comment(0), ...TIMELINE];
    await writeRecord({}, history);
    await vi.waitFor(() => expect(messages()).toHaveLength(3));
    expect(host.querySelector(".chat-enter")).toBeNull();
    shown = false;
    chat.visibilityChanged();
    const hidden = [...history, comment(6)];
    await writeRecord({}, hidden);
    await vi.waitFor(() => expect(messages()).toHaveLength(4));
    shown = true;
    chat.visibilityChanged();
    expect(host.querySelector(".chat-enter")).toBeNull();
    await writeRecord({}, [...hidden, ...[7, 8, 9, 10].map((n) => comment(n))]);
    await vi.waitFor(() => expect(messages()).toHaveLength(8));
    expect(host.querySelector(".chat-enter")).toBeNull();
  });

  it("keeps the elements a cache write did not change", async () => {
    await mounted();
    const first = host.querySelector(".task-chat-message");
    await writeRecord({}, [...TIMELINE, comment(6, { author: AGENT, body: "Done." })]);
    await vi.waitFor(() => expect(messages()).toHaveLength(3));
    expect(host.querySelector(".task-chat-message")).toBe(first);
  });

  it("asks the bridge for this task and paints what it answers", async () => {
    call = vi.fn(async (method) => (method === "tasks.get"
      ? record({ title: "Redesign inbox and chat" }, [...TIMELINE, comment(6, { author: AGENT, body: "Done." })]) : {}));
    await mounted();
    await vi.waitFor(() => expect(messages()).toContain("Done."));
    expect(listed("tasks.get")[0][1]).toMatchObject({ task_id: "task-1" });
    expect(host.querySelector("[data-task-chat-title]").textContent).toBe("Redesign inbox and chat");
    expect(durable.register).toHaveBeenCalledWith({ deviceId: "dev-1", projectId: "proj-1", scope: { kind: "task", task_id: "task-1" } });
  });

  it("requests a new snapshot for an open task on a truncated push", async () => {
    durable.owns = true;
    await mounted();
    durable.wake.mockClear();
    watchers.at(-1).onChanges([{ entity_id: "proj-1", tasks: { task_ids: [], truncated: true } }]);
    await vi.waitFor(() => expect(durable.wake).toHaveBeenCalledWith("dev-1", expect.any(Function), ["task-1"]));
    expect(listed("tasks.get")).toHaveLength(0);
  });

  it("reads again when a push names this task, and only then", async () => {
    let answers = 0;
    call = vi.fn(async (method) => {
      if (method !== "tasks.get") return {};
      answers += 1;
      return record({}, answers > 1 ? [...TIMELINE, comment(6, { author: AGENT, body: "Pushed." })] : TIMELINE);
    });
    await mounted();
    await vi.waitFor(() => expect(listed("tasks.get")).toHaveLength(1));
    const watcher = watchers.at(-1);
    expect(watcher).toMatchObject({ entity: "proj-1", deviceId: "dev-1", mode: "realtime" });
    watcher.onChanges([{ tasks: { task_ids: ["task-2"] } }]);
    watcher.onChanges([{ tasks: { task_ids: ["task-1"] } }]);
    await vi.waitFor(() => expect(messages()).toContain("Pushed."));
    expect(listed("tasks.get")).toHaveLength(2);
  });

  it("says so when the task has neither a message nor a conversation yet", async () => {
    await writeRecord({ body: "" }, []);
    mount();
    await vi.waitFor(() => expect(host.querySelector("[data-task-chat-empty]").hidden).toBe(false));
    expect(host.querySelectorAll(".task-chat-item")).toHaveLength(0);
  });
});

describe("header", () => {
  it("keeps the task number when two columns hide Back", async () => {
    await mounted();
    const single = [...host.querySelectorAll("[data-task-chat-single]")];
    expect(host.dataset.header).toBe("single");
    expect(single.every((element) => !element.hidden)).toBe(true);
    expect(host.querySelector("[data-task-chat-back-label]").textContent).toBe("Inbox");
    chat.setHeader("compact");
    expect(host.dataset.header).toBe("compact");
    expect(single.every((element) => element.hidden)).toBe(true);
    expect(host.querySelector("a.task-chat-crumb-number").closest("[hidden]")).toBeNull();
  });

  it("leaves whatever the shell put in the header slot alone", async () => {
    await mounted();
    const layout = document.createElement("button");
    host.querySelector("[data-task-chat-header-slot]").append(layout);
    chat.setHeader("compact");
    chat.feedMoved();
    await writeRecord({ title: "Renamed" });
    await vi.waitFor(() => expect(host.querySelector("[data-task-chat-title]").textContent).toBe("Renamed"));
    expect(host.querySelector("[data-task-chat-header-slot]").firstElementChild).toBe(layout);
  });

  it("hands Back and Open in project to the shell and navigates nothing itself", async () => {
    const before = window.location.href;
    await mounted();
    host.querySelector("[data-task-chat-back]").click();
    expect(onBack).toHaveBeenCalledTimes(1);
    const number = host.querySelector("a.task-chat-crumb-number");
    const elsewhere = new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true });
    number.dispatchEvent(elsewhere);
    expect(elsewhere.defaultPrevented).toBe(false);
    expect(onOpenInProject).not.toHaveBeenCalled();
    number.click();
    expect(onOpenInProject).toHaveBeenCalledWith({ name: "trackerTask", deviceId: "dev-1", projectId: "proj-1", taskId: "task-1" });
    expect(window.location.href).toBe(before);
  });
});

describe("agent actions", () => {
  const run = () => host.querySelector("[data-task-chat-run]");

  it("folds an agent's own actions on this task into one closed run", async () => {
    await mounted();
    expect(host.querySelectorAll("[data-task-chat-run]")).toHaveLength(1);
    expect(run().querySelector(".task-chat-run-label").textContent).toBe("2 actions · 1m 30s");
    expect(run().getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector(".task-chat-run-clip").hasAttribute("inert")).toBe(true);
  });

  it("opens a run in place and keeps it open across a cache write", async () => {
    await mounted();
    const item = run().closest("li");
    run().click();
    expect(run().closest("li")).toBe(item);
    expect(item.classList.contains("is-open")).toBe(true);
    expect(run().getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector(".task-chat-run-clip").hasAttribute("inert")).toBe(false);
    await writeRecord({}, [...TIMELINE, comment(6, { author: AGENT, body: "Done." })]);
    await vi.waitFor(() => expect(messages()).toHaveLength(3));
    expect(run().getAttribute("aria-expanded")).toBe("true");
    run().click();
    expect(run().getAttribute("aria-expanded")).toBe("false");
  });

  it("draws no action the record does not tie to this task and an agent", async () => {
    await writeRecord({}, [
      comment(2),
      event(3, { kind: "moved", actor: AGENT, task_id: "task-2", payload: { from: "backlog", to: "ready" } }),
      event(4, { kind: "moved", actor: { kind: "agent", agent_id: "" }, payload: { from: "ready", to: "done" } }),
      event(5, { kind: "moved", actor: { kind: "agent", agent_id: "agent-1" }, task_id: undefined, payload: { from: "ready", to: "done" } }),
    ]);
    await mounted();
    expect(host.querySelectorAll("[data-task-chat-run]")).toHaveLength(0);
    expect(host.querySelectorAll(".task-chat-item")).toHaveLength(1);
  });
});

describe("reading", () => {
  const unreadTimeline = [
    event(1, { kind: "created", actor: { kind: "user" } }),
    comment(2, { author: AGENT, body: "First unread." }),
    comment(3, { author: AGENT, body: "Second unread." }),
  ];
  const marks = () => listed("tasks.read_through").map(([, params]) => params.event_id);

  beforeEach(async () => {
    carriesWatching = true;
    mockChatViewport();
    await writeRecord({ read_through: unreadTimeline[0].id }, unreadTimeline);
  });

  it("draws Unread before the first unread message and keeps it there for the visit", async () => {
    await mounted();
    const divider = () => host.querySelector("[data-task-chat-unread]");
    expect(divider().nextElementSibling.textContent).toContain("First unread.");
    await writeRecord({ read_through: unreadTimeline[2].id }, unreadTimeline);
    await vi.waitFor(async () => expect((await trackerCache.readTaskRecord("dev-1", "proj-1", "task-1")).task.read_through).toBe(unreadTimeline[2].id));
    await new Promise((done) => setTimeout(done, 20));
    expect(divider().nextElementSibling.textContent).toContain("First unread.");
  });

  it("marks what the reader has on screen as read, through tasks.read_through", async () => {
    await mounted();
    await vi.waitFor(() => expect(marks()).toEqual([unreadTimeline[2].id]));
    expect(listed("tasks.read_through")[0][1]).toEqual({ task_id: "task-1", event_id: unreadTimeline[2].id });
  });

  it("stops the read mark before an unattributed task action even when a later comment is visible", async () => {
    const hidden = event(3, { kind: "moved", actor: { kind: "agent" } });
    const later = comment(4, { author: AGENT, body: "Later reply." });
    await writeRecord({ read_through: unreadTimeline[0].id }, [...unreadTimeline.slice(0, 2), hidden, later]);
    await mounted();
    expect(messages()).toEqual(["First unread.", "Later reply."]);
    expect(host.querySelector("[data-task-chat-run]")).toBeNull();
    await vi.waitFor(() => expect(marks().length).toBeGreaterThan(0));
    expect(marks()).toEqual([unreadTimeline[1].id]);
    await writeRecord({ read_through: hidden.id }, [...unreadTimeline.slice(0, 2), hidden, later]);
    await vi.waitFor(() => expect(marks().at(-1)).toBe(later.id));
  });

  it("marks nothing while the shell says the chat is not shown, and catches up when it is", async () => {
    shown = false;
    await mounted();
    await new Promise((done) => setTimeout(done, 40));
    expect(marks()).toEqual([]);
    shown = true;
    chat.visibilityChanged();
    await vi.waitFor(() => expect(marks()).toEqual([unreadTimeline[2].id]));
  });

  it("marks nothing on a bridge that does not carry watching", async () => {
    carriesWatching = false;
  carriesTimelinePaging = false;
    await mounted();
    await new Promise((done) => setTimeout(done, 40));
    expect(marks()).toEqual([]);
  });
});

describe("replying", () => {
  it("moves focus with the composer and announces each change once", async () => {
    await mounted();
    const form = field().form;
    const live = form.querySelector("[data-comment-announcement]");
    const editor = field();
    editor.focus();
    type(editor, "Keep me");
    await writeRecord({ status: "done" });
    await vi.waitFor(() => expect(editor.readOnly).toBe(true));
    const button = form.querySelector("[data-task-comment-status]");
    expect(document.activeElement).toBe(button);
    expect(button.textContent).toBe("Change status");
    expect(live.textContent).toContain("Done");
    expect(form.querySelector("[data-task-comment-restriction]").textContent).toContain("Draft kept");
    const announced = live.firstChild;
    await writeRecord({ status: "done", title: "Renamed" });
    await vi.waitFor(() => expect(host.querySelector(".task-chat-title").textContent).toBe("Renamed"));
    expect(live.firstChild).toBe(announced);
    await writeRecord({ status: "ready" });
    await vi.waitFor(() => expect(document.activeElement).toBe(editor));
    expect(live.textContent).toBe("Comments are open again.");
    expect(editor.value).toBe("Keep me");
  });

  it("opens the status picker from a finished chat", async () => {
    await mounted();
    await writeRecord({ status: "closed" });
    await vi.waitFor(() => expect(field().readOnly).toBe(true));
    host.querySelector("[data-task-comment-status]").click();
    expect(document.querySelector("#task-status").value).toBe("closed");
  });

  it("offers versioned reopening for a closed review but never for a merge", async () => {
    const { rememberReviewSupport } = await import("../src/core/taskReviewSupport.js");
    await rememberReviewSupport("dev-1", { reviews: { pullRequests: true, reopen: true } });
    await mounted();
    const review = { task_id: "task-1", version: 3, status: "rejected" };
    await writeRecord({ review_summary: review });
    const button = host.querySelector("[data-task-comment-status]");
    await vi.waitFor(() => expect(field().readOnly).toBe(true));
    expect(button.hidden).toBe(false);
    expect(button.textContent).toBe("Reopen review");
    button.click();
    await vi.waitFor(() => expect(listed("tasks.review.reopen")[0][1]).toEqual({ task_id: "task-1", expected_version: 3 }));
    await writeRecord({ review_summary: { ...review, version: 4, status: "merged" } });
    await vi.waitFor(() => expect(host.querySelector("[data-task-comment-terminal]").textContent).toContain("merged"));
    expect(button.hidden).toBe(true);
  });

  it.each([
    [{ status: "done" }, "Done"],
    [{ status: "closed" }, "Closed"],
    [{ status: "in_progress", state: "closed" }, "Closed"],
  ])("keeps a draft while replies and attachments are locked for %j", async (status, label) => {
    await mounted();
    type(field(), "Keep this draft.");
    await writeRecord(status);
    await vi.waitFor(() => expect(field().readOnly).toBe(true));
    expect(send().disabled).toBe(true);
    expect(host.querySelector("[data-task-comment-terminal]").textContent).toContain(label);
    const form = field().form;
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: { files: [new File(["draft"], "draft.txt")] } });
    form.dispatchEvent(drop);
    expect(notifyError).toHaveBeenCalledWith(expect.stringMatching(/read-only/i));
    form.requestSubmit();
    await vi.waitFor(async () => expect((await savedDraft()).body).toBe("Keep this draft."));
    expect(listed("tasks.attach")).toEqual([]);
    expect(listed("tasks.comment")).toEqual([]);

    await writeRecord({ status: "backlog", state: "open" });
    await vi.waitFor(() => expect(send().disabled).toBe(false));
    expect(field().value).toBe("Keep this draft.");
    expect(listed("tasks.comment")).toEqual([]);
    form.requestSubmit();
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
    expect(listed("tasks.comment")[0][1].body).toBe("Keep this draft.");
  });

  it("refreshes on a terminal refusal, blocks Retry, and allows checking unknown outcomes", async () => {
    let completion;
    call = vi.fn(async (method) => (method === "tasks.get" ? record(completion) : {}));
    const operations = [];
    const listeners = new Set();
    const update = () => listeners.forEach((notify) => notify());
    const checkAgain = vi.fn();
    await mounted({ writeOperations: {
      readOperations: () => operations,
      subscribe: (notify) => { listeners.add(notify); return () => listeners.delete(notify); },
      checkAgain, dismiss: vi.fn(),
    } });
    const owner = { kind: "task-comment", taskId: "task-1", projectId: "proj-1" };
    completion = { status: "done" };
    operations.push(
      { operationId: "refused", owner, state: "failed", effect: "unapplied",
        error: { code: "task_terminal" }, draft: { body: "Please keep this." } },
      { operationId: "unknown", owner, state: "outcome_unknown" },
    );
    update();
    const refused = host.querySelector('[data-write-operation="refused"] [data-write-action="retry"]');
    await vi.waitFor(() => expect(field().readOnly).toBe(true));
    expect(host.querySelector('[data-write-operation="refused"] [data-write-action="retry"]').disabled).toBe(true);
    // Even an old Retry control must recheck the current task state before posting.
    refused.click();
    const unknown = host.querySelector('[data-write-operation="unknown"] [data-write-action="retry"]');
    expect(unknown.disabled).toBe(false);
    unknown.click();
    expect(checkAgain).toHaveBeenCalledWith("unknown");
    expect(listed("tasks.comment")).toEqual([]);
    await vi.waitFor(() => expect(field().value).toBe("Please keep this."));
  });

  it("sends the reply as a task comment and empties the box", async () => {
    await mounted();
    expect(send().disabled).toBe(true);
    type(field(), "Yes, in place.");
    expect(send().disabled).toBe(false);
    host.querySelector("[data-task-composer]").requestSubmit();
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
    const [, params, options] = listed("tasks.comment")[0];
    expect(params).toEqual({ task_id: "task-1", body: "Yes, in place." });
    expect(options.owner).toEqual({ kind: "task-comment", taskId: "task-1", projectId: "proj-1" });
    expect(options.operationId).toEqual(expect.any(String));
    await vi.waitFor(() => expect(field().value).toBe(""));
    await vi.waitFor(async () => expect((await savedDraft()).body).toBe(""));
  });

  it("sends on Ctrl+Enter and never sends an empty reply", async () => {
    await mounted();
    const press = () => field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
    press();
    type(field(), "   ");
    press();
    await new Promise((done) => setTimeout(done, 20));
    expect(listed("tasks.comment")).toHaveLength(0);
    type(field(), "Ship it.");
    press();
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
  });

  it("keeps the reply and says so when the bridge refuses it", async () => {
    call = vi.fn((method) => {
      if (method === "tasks.get") return new Promise(() => {});
      return method === "tasks.comment" ? Promise.reject(new Error("task is archived")) : Promise.resolve({});
    });
    await mounted();
    type(field(), "Still here?");
    host.querySelector("[data-task-composer]").requestSubmit();
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalledWith("Could not send this reply", "task is archived"));
    expect(field().value).toBe("Still here?");
    await vi.waitFor(() => expect(send().disabled).toBe(false));
  });

  it("sends a dropped file with the reply, through tasks.attach", async () => {
    call = vi.fn(async (method) => {
      if (method === "tasks.get") return new Promise(() => {});
      return method === "tasks.attach" ? { name: "shot.png", path: "/store/abc-shot.png", mime: "image/png", size: 3 } : {};
    });
    await mounted();
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: { files: [new File(["png"], "shot.png", { type: "image/png" })] } });
    host.querySelector("[data-task-composer]").dispatchEvent(drop);
    await vi.waitFor(() => expect(host.querySelector(".composer-chip.ready")).not.toBeNull());
    expect(listed("tasks.attach")[0][1]).toMatchObject({ project_id: "proj-1", filename: "shot.png" });
    expect(send().disabled).toBe(false);
    host.querySelector("[data-task-composer]").requestSubmit();
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
    expect(listed("tasks.comment")[0][1]).toEqual({
      task_id: "task-1", body: "", attachments: [{ name: "shot.png", path: "/store/abc-shot.png", mime: "image/png", size: 3 }],
    });
  });

  it("mentions an agent on the task at the caret", async () => {
    await mounted();
    const press = host.querySelector("[data-task-chat-mention]");
    const menu = host.querySelector("[data-task-chat-mention-menu]");
    type(field(), "Thanks ");
    field().setSelectionRange(7, 7);
    press.click();
    expect(menu.hidden).toBe(false);
    expect(press.getAttribute("aria-expanded")).toBe("true");
    menu.querySelector('[data-task-chat-mention-option="@agent:agent-1"]').click();
    expect(field().value).toBe("Thanks @agent:agent-1 ");
    expect(menu.hidden).toBe(true);
    expect(press.getAttribute("aria-expanded")).toBe("false");
    await chat.dispose();
    chat = null;
    await vi.waitFor(async () => expect((await savedDraft())?.body).toBe("Thanks @agent:agent-1 "));
  });

  it("closes the mention menu on Escape", async () => {
    await mounted();
    host.querySelector("[data-task-chat-mention]").click();
    const menu = host.querySelector("[data-task-chat-mention-menu]");
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(menu.hidden).toBe(true);
  });

  it("focuses the reply box when the shell asks", async () => {
    await mounted();
    chat.focusComposer();
    expect(document.activeElement).toBe(field());
  });
});

describe("questions", () => {
  it("draws a pending ask as a question and dismisses it through the task's own verb", async () => {
    const ask = comment(6, { author: AGENT, body: "Ship today?", ask_pending: true, mentions_user: true });
    await writeRecord({}, [...TIMELINE, ask]);
    await mounted();
    const question = host.querySelector(".task-chat-question");
    expect(question.querySelector(".task-chat-question-label").textContent).toBe("Question for you");
    question.querySelector("[data-task-chat-dismiss]").click();
    await vi.waitFor(() => expect(listed("tasks.dismiss_ask")).toHaveLength(1));
    expect(listed("tasks.dismiss_ask")[0][1]).toEqual({ task_id: "task-1", comment_id: ask.id });
  });

  it("says under the comment how its alert ended, as soon as it does", async () => {
    const { alertOf, cacheAlertSupport } = await import("./alertsFixture.js");
    const { writeAlerts } = await import("../src/core/alertCache.js");
    await cacheAlertSupport("dev-1");
    try {
      const alert = alertOf({ id: "al-chat", source: { kind: "task", task_id: "task-1", comment_id: id("tc", 6) }, options: [{ id: "one", label: "Ship" }] });
      await writeRecord({}, [...TIMELINE, comment(6, { author: AGENT, body: "Ship today?", ask_pending: true, mentions_user: true, alert }), comment(8)]);
      await mounted();
      await vi.waitFor(() => expect(host.textContent).toContain("Ship today?"));
      expect(host.querySelector(".task-chat-question, .alert-outcome")).toBeNull();
      await writeAlerts("dev-1", [{ ...alert, state: "answered", revision: alert.revision + 1,
        resolution: { by: { kind: "user" }, at: comment(7).created_at, option_ids: ["one"] } }]);
      await vi.waitFor(() => expect(host.querySelector(".alert-outcome")?.textContent).toBe("Answered · Ship"));
      const answer = host.querySelector('[data-alert-answer="al-chat"]');
      expect(answer.textContent).toContain("Ship");
      expect(answer.previousElementSibling.id).toContain(comment(6).id);
      expect(answer.nextElementSibling.id).toContain(comment(8).id);
      expect(answer.hasAttribute("data-task-chat-rows")).toBe(false);
      expect(listed("tasks.comment")).toHaveLength(0);
    } finally {
      await cacheAlertSupport("dev-1", false);
    }
  });
});

describe("drafts", () => {
  it("saves what was typed when the chat is taken down, and shows it when it comes back", async () => {
    await mounted();
    type(field(), "Half a thought");
    chat.dispose();
    chat = null;
    document.body.innerHTML = '<div id="pane"></div>';
    host = document.querySelector("#pane");
    mount();
    await vi.waitFor(() => expect(field().value).toBe("Half a thought"));
  });

  it("keeps a draft per task", async () => {
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-2", { task: task({ id: "task-2", number: 1640 }), timeline: [] });
    await mounted();
    type(field(), "For the first task");
    chat.dispose();
    document.body.innerHTML = '<div id="pane"></div>';
    host = document.querySelector("#pane");
    mount({ taskId: "task-2" });
    await vi.waitFor(() => expect(host.querySelector("[data-task-chat-title]").textContent).not.toBe(""));
    await new Promise((done) => setTimeout(done, 20));
    expect(field().value).toBe("");
  });
});

describe("a task open in the chat and on its full page", () => {
  let pageHost, page;
  const pageField = () => pageHost.querySelector("#task-comment");

  beforeEach(async () => {
    document.body.innerHTML = '<div id="pane"></div><div id="page"></div>';
    host = document.querySelector("#pane");
    pageHost = document.querySelector("#page");
    const { mountTaskPage } = await import("../src/core/trackerTaskPage.js");
    page = mountTaskPage(pageHost, {
      deviceId: "dev-1", projectId: "proj-1", projectKey: PROJECT_KEY, taskId: "task-1", callRpc: call,
      catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }),
      feed: () => feed, navigate: vi.fn(),
    });
    mount();
    await vi.waitFor(() => {
      expect(pageField()).not.toBeNull();
      expect(host.querySelector(".task-chat-item")).not.toBeNull();
    });
  });

  afterEach(() => page.dispose());

  it("shares the selected parent, cancels without losing text, and sends the chosen comment", async () => {
    const target = id("tc", 5);
    const press = (root) => root.querySelector(`[data-reply-to="${target}"]`).click();
    const preview = (root) => root.querySelector("[data-task-composer] .reply-quote");
    type(field(), "Thanks @agent:agent-1");
    press(host);
    expect(document.activeElement).toBe(field());
    expect(preview(host).textContent).toContain("On it.");
    await vi.waitFor(() => expect(preview(pageHost)?.textContent).toContain("On it."));
    pageField().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await vi.waitFor(() => expect(preview(host)).toBeNull());
    expect(field().value).toBe("Thanks @agent:agent-1");
    press(pageHost);
    expect(document.activeElement).toBe(pageField());
    pageHost.querySelector('[aria-label="Cancel reply"]').click();
    expect(preview(pageHost)).toBeNull();
    press(pageHost);
    await vi.waitFor(() => expect(preview(host)?.textContent).toContain("On it."));
    send().click();
    expect(preview(host)).toBeNull();
    expect(host.querySelector("[data-pending-task-comment] .reply-quote").textContent).toContain("On it.");
    await vi.waitFor(() => expect(listed("tasks.comment")[0]?.[1]).toMatchObject({
      reply_to: target, body: "Thanks @agent:agent-1",
    }));
    await vi.waitFor(() => expect(preview(pageHost)).toBeNull());
  });

  it("shares one draft: what is typed in either reaches the other", async () => {
    type(pageField(), "Typed on the page");
    await vi.waitFor(() => expect(field().value).toBe("Typed on the page"));
    type(field(), "Typed on the page, finished in the chat");
    await vi.waitFor(() => expect(pageField().value).toBe("Typed on the page, finished in the chat"));
  });

  it("never lets the composer that fell behind overwrite the newer edit", async () => {
    type(field(), "Old words from the chat");
    await vi.waitFor(() => expect(pageField().value).toBe("Old words from the chat"));
    type(pageField(), "Newer words from the page");
    await vi.waitFor(async () => expect((await savedDraft()).body).toBe("Newer words from the page"));
    chat.dispose();
    chat = null;
    await new Promise((done) => setTimeout(done, 250));
    expect((await savedDraft()).body).toBe("Newer words from the page");
    expect(pageField().value).toBe("Newer words from the page");
  });

  it("empties both boxes when the reply is sent from one, and sends it once", async () => {
    type(field(), "Sent from the chat");
    await vi.waitFor(() => expect(pageField().value).toBe("Sent from the chat"));
    host.querySelector("[data-task-composer]").requestSubmit();
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
    await vi.waitFor(() => {
      expect(field().value).toBe("");
      expect(pageField().value).toBe("");
    });
    expect(listed("tasks.comment")).toHaveLength(1);
  });
});

/** Take the chat down and stand the same task up again, as the inbox does
 *  when the reader chooses another task and then this one. */
async function comeBack(over) {
  chat.dispose();
  document.body.innerHTML = '<div id="pane"></div>';
  host = document.querySelector("#pane");
  return mounted(over);
}

describe("returning to a task (#1670)", () => {
  const notes = Array.from({ length: 12 }, (_, index) => comment(index + 1, { author: AGENT, body: `Note ${index + 1}.` }));
  const allRead = { read_through: notes.at(-1).id };
  // The pane shows two and a half messages, so Note 8 at its top edge is well
  // short of the end: within a few pixels of the end a reader is at the end.
  const layout = { pitch: 24, height: 60 };
  const pane = () => host.querySelector("[data-task-chat-scroll]");
  const noteElement = (number) => [...host.querySelectorAll(".task-chat-message")]
    .find((element) => element.textContent.includes(`Note ${number}.`));
  const topOf = (element) => element.getBoundingClientRect().top;
  const end = () => pane().scrollHeight - pane().clientHeight;
  const settled = () => new Promise((done) => setTimeout(done, 60));
  const marks = () => listed("tasks.read_through").map(([, params]) => params.event_id);

  /** A scroller for jsdom: every transcript item is one row `layout.pitch`
   *  apart, the pane is `layout.height` tall, and scrollTop is held to the
   *  range a browser would allow. Chromium checks the real geometry. */
  function mockScrollingChat() {
    const nativeRect = Element.prototype.getBoundingClientRect;
    const isPane = (element) => Boolean(element.matches?.("[data-task-chat-scroll]"));
    const rowsOf = (scroller) => [...scroller.querySelectorAll(".task-chat-transcript > li")];
    const tops = new WeakMap();
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
      const scroller = this.closest("[data-task-chat-scroll]");
      if (!scroller) return nativeRect.call(this);
      if (scroller === this) return new DOMRect(0, 0, 400, layout.height);
      const row = this.closest(".task-chat-transcript > li");
      if (!row) return nativeRect.call(this);
      return new DOMRect(0, rowsOf(scroller).indexOf(row) * layout.pitch - scroller.scrollTop, 400, layout.pitch - 4);
    });
    const ofPane = (answer) => ({ configurable: true, get() { return isPane(this) ? answer(this) : 0; } });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", ofPane(() => layout.height));
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", ofPane((scroller) => rowsOf(scroller).length * layout.pitch));
    Object.defineProperty(HTMLElement.prototype, "scrollTop", {
      configurable: true,
      get() { return tops.get(this) ?? 0; },
      set(top) { tops.set(this, Math.max(0, Math.min(top, this.scrollHeight - this.clientHeight))); },
    });
  }

  /** The reader turns the wheel until `element` stands `offset` below the
   *  pane's top edge. */
  function readerScrollsTo(element, offset = 2) {
    pane().dispatchEvent(new Event("wheel"));
    pane().scrollTop += topOf(element) - offset;
    pane().dispatchEvent(new Event("scroll"));
  }

  const openedAtTheEnd = () => vi.waitFor(() => expect(pane().scrollTop).toBe(end()));
  const openedAtUnread = () => vi.waitFor(() => expect(topOf(host.querySelector("[data-task-chat-unread]"))).toBe(12));

  beforeEach(async () => {
    layout.pitch = 24;
    layout.height = 60;
    mockScrollingChat();
  });

  afterEach(() => {
    delete HTMLElement.prototype.scrollHeight;
    delete HTMLElement.prototype.scrollTop;
  });

  describe("the reading position", () => {
    beforeEach(() => writeRecord(allRead, notes));

    it("puts the reader back on the message they were reading, where it stood", async () => {
      await mounted();
      await openedAtTheEnd();
      readerScrollsTo(noteElement(8));
      expect(topOf(noteElement(7))).toBeLessThan(0);
      await comeBack();
      await vi.waitFor(() => expect(topOf(noteElement(8))).toBe(2));
      await settled();
      expect(topOf(noteElement(8))).toBe(2);
      // Nothing that was already said arrives a second time.
      expect(host.querySelector(".chat-enter")).toBeNull();
    });

    it("finds that message again when the layout it comes back to is another", async () => {
      await mounted();
      await openedAtTheEnd();
      readerScrollsTo(noteElement(8));
      const pixel = pane().scrollTop;
      chat.dispose();
      layout.pitch = 40; // a narrower column: every message is taller
      document.body.innerHTML = '<div id="pane"></div>';
      host = document.querySelector("#pane");
      await mounted();
      await vi.waitFor(() => expect(topOf(noteElement(8))).toBe(2));
      expect(pane().scrollTop).not.toBe(pixel);
    });

    const ownReply = comment(13, { body: "Mine, written on the task page." });
    const readerRestsAtTheEnd = async () => {
      pane().dispatchEvent(new Event("wheel"));
      pane().scrollTop = end();
      pane().dispatchEvent(new Event("scroll"));
      await new Promise((done) => setTimeout(done, 250));
    };

    it("follows the end for a reader who left at the end, when the conversation grew with nothing unread", async () => {
      await mounted();
      await openedAtTheEnd();
      await readerRestsAtTheEnd();
      const leftAt = pane().scrollTop;
      chat.dispose();
      await writeRecord(allRead, [...notes, ownReply]);
      document.body.innerHTML = '<div id="pane"></div>';
      host = document.querySelector("#pane");
      await mounted();
      await vi.waitFor(() => expect(messages()).toContain("Mine, written on the task page."));
      await settled();
      expect(pane().scrollTop).toBe(end());
      expect(pane().scrollTop).toBeGreaterThan(leftAt);
    });

    it("still knows a reader was at the end when the pane had collapsed before the chat is taken down", async () => {
      await mounted();
      await openedAtTheEnd();
      await readerRestsAtTheEnd();
      layout.height = 0; // collapsed: the messages keep their boxes, the pane has no height
      chat.dispose();
      layout.height = 60;
      await writeRecord(allRead, [...notes, ownReply]);
      document.body.innerHTML = '<div id="pane"></div>';
      host = document.querySelector("#pane");
      await mounted();
      await vi.waitFor(() => expect(messages()).toContain("Mine, written on the task page."));
      await settled();
      expect(pane().scrollTop).toBe(end());
    });

    it("opens at Unread when something was said while the reader was away", async () => {
      await mounted();
      await openedAtTheEnd();
      readerScrollsTo(noteElement(8));
      chat.dispose();
      await writeRecord(allRead, [...notes, comment(13, { author: AGENT, body: "Said while away." })]);
      document.body.innerHTML = '<div id="pane"></div>';
      host = document.querySelector("#pane");
      await mounted();
      const divider = () => host.querySelector("[data-task-chat-unread]");
      await vi.waitFor(() => expect(divider()).not.toBeNull());
      await settled();
      expect(divider().nextElementSibling.textContent).toContain("Said while away.");
      expect(topOf(divider())).toBeGreaterThanOrEqual(0);
      expect(topOf(divider())).toBeLessThan(layout.height);
      expect(topOf(noteElement(8))).toBeLessThan(0);
    });

    it("opens as it always did when the message it left on is no longer in the conversation", async () => {
      await mounted();
      await openedAtTheEnd();
      readerScrollsTo(noteElement(8));
      chat.dispose();
      await writeRecord(allRead, notes.filter((note) => note !== notes[7]));
      document.body.innerHTML = '<div id="pane"></div>';
      host = document.querySelector("#pane");
      await mounted();
      await openedAtTheEnd();
    });

    it("keeps the place of a reader whose next visit ended before it had landed", async () => {
      await mounted();
      await openedAtTheEnd();
      readerScrollsTo(noteElement(8));
      chat.dispose();
      document.body.innerHTML = '<div id="pane"></div>';
      host = document.querySelector("#pane");
      mount();
      await comeBack();
      await vi.waitFor(() => expect(topOf(noteElement(8))).toBe(2));
    });

    it("keeps the last place it saw when the pane is gone by the time the chat is taken down", async () => {
      await mounted();
      await openedAtTheEnd();
      readerScrollsTo(noteElement(8));
      await new Promise((done) => setTimeout(done, 250));
      layout.height = 0; // the panel is no longer laid out
      chat.dispose();
      layout.height = 60;
      document.body.innerHTML = '<div id="pane"></div>';
      host = document.querySelector("#pane");
      await mounted();
      await vi.waitFor(() => expect(topOf(noteElement(8))).toBe(2));
    });

    it("remembers each task's place apart", async () => {
      await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-2", {
        task: task({ id: "task-2", number: 1640, ...allRead }),
        timeline: notes.map((note) => ({ ...note, task_id: "task-2" })),
      });
      await mounted();
      await openedAtTheEnd();
      readerScrollsTo(noteElement(8));
      await comeBack({ taskId: "task-2" });
      await openedAtTheEnd();
      await settled();
      expect(pane().scrollTop).toBe(end());
      await comeBack();
      await vi.waitFor(() => expect(topOf(noteElement(8))).toBe(2));
    });
  });

  describe("the reading position beside an Unread line", () => {
    beforeEach(() => writeRecord({ read_through: notes[1].id }, notes));

    it("returns to the place, not to an Unread line the reader had already left behind", async () => {
      await mounted();
      await openedAtUnread();
      readerScrollsTo(noteElement(8));
      await comeBack();
      await vi.waitFor(() => expect(topOf(noteElement(8))).toBe(2));
      expect(host.querySelector("[data-task-chat-unread]").nextElementSibling).toBe(noteElement(3));
    });

    it("marks nothing read above the place it returned to", async () => {
      carriesWatching = true;
      await mounted();
      await openedAtUnread();
      await vi.waitFor(() => expect(marks().length).toBeGreaterThan(0));
      readerScrollsTo(noteElement(8));
      await settled();
      const marked = marks().length;
      await comeBack();
      await vi.waitFor(() => expect(topOf(noteElement(8))).toBe(2));
      await settled();
      // Notes 3 to 7 are unread and above the pane: the mark stays before them.
      expect(marks().slice(marked)).toEqual([]);
    });

    it("opens at the Unread line when the message it left on is no longer in the conversation", async () => {
      await mounted();
      await openedAtUnread();
      readerScrollsTo(noteElement(8));
      chat.dispose();
      await writeRecord({ read_through: notes[1].id }, notes.filter((note) => note !== notes[7]));
      document.body.innerHTML = '<div id="pane"></div>';
      host = document.querySelector("#pane");
      await mounted();
      await openedAtUnread();
      await settled();
      expect(topOf(host.querySelector("[data-task-chat-unread]"))).toBe(12);
    });

    it("stays at the end for a reader who left at the end, whatever is still marked unread", async () => {
      await mounted();
      await openedAtUnread();
      pane().dispatchEvent(new Event("wheel"));
      pane().scrollTop = end();
      pane().dispatchEvent(new Event("scroll"));
      await comeBack();
      await vi.waitFor(() => expect(pane().scrollTop).toBe(end()));
      await settled();
      expect(pane().scrollTop).toBe(end());
    });
  });

  describe("a visit that never found where it opens", () => {
    it("leaves nothing to come back to: the next visit opens at its Unread line", async () => {
      // The read mark is before the page the cache holds, so the visit waits
      // for earlier history to learn where Unread goes. It never arrives.
      await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", {
        ...record({ read_through: id("tc", 0) }, notes), has_more: true, next_cursor: "earlier",
      });
      await mounted();
      await vi.waitFor(() => expect(noteElement(12)).toBeDefined());
      await settled();
      chat.dispose();
      await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", {
        ...record({ read_through: notes[1].id }, notes), has_more: false, next_cursor: null,
      });
      document.body.innerHTML = '<div id="pane"></div>';
      host = document.querySelector("#pane");
      await mounted();
      await openedAtUnread();
      await settled();
      expect(topOf(host.querySelector("[data-task-chat-unread]"))).toBe(12);
    });
  });

  describe("the draft's selection", () => {
    beforeEach(() => writeRecord(allRead, notes));

    const selected = () => [field().selectionStart, field().selectionEnd, field().selectionDirection];
    const draftIs = (text) => vi.waitFor(() => expect(field().value).toBe(text));

    it("puts the selection back in a draft that still reads the same", async () => {
      await mounted();
      type(field(), "One draft");
      field().setSelectionRange(1, 4, "backward");
      await comeBack();
      await draftIs("One draft");
      expect(selected()).toEqual([1, 4, "backward"]);
    });

    it("leaves the caret where the browser put it when the draft was changed elsewhere", async () => {
      await mounted();
      type(field(), "One draft");
      field().setSelectionRange(1, 4, "backward");
      chat.dispose();
      const elsewhere = uiState.watchUiState(draftAddress(), () => {});
      await elsewhere.write({ body: "One craft" });
      elsewhere.dispose();
      document.body.innerHTML = '<div id="pane"></div>';
      host = document.querySelector("#pane");
      await mounted();
      await draftIs("One craft");
      await settled();
      expect(selected().slice(0, 2)).toEqual([9, 9]);
    });

    it("leaves a reader who is already in the box where they are", async () => {
      await mounted();
      type(field(), "One draft");
      field().setSelectionRange(1, 4, "backward");
      chat.dispose();
      document.body.innerHTML = '<div id="pane"></div>';
      host = document.querySelector("#pane");
      mount();
      field().dispatchEvent(new Event("pointerdown"));
      await draftIs("One draft");
      await settled();
      expect(selected().slice(0, 2)).toEqual([9, 9]);
    });

    it("does not take focus from where the reader is, in a browser that focuses a box whose selection is set", async () => {
      await mounted();
      type(field(), "One draft");
      field().setSelectionRange(1, 4, "backward");
      chat.dispose();
      document.body.innerHTML = '<button id="elsewhere">List</button><div id="pane"></div>';
      host = document.querySelector("#pane");
      const elsewhere = document.querySelector("#elsewhere");
      elsewhere.focus();
      mount();
      // WebKit focuses a text control whose selection is set (its bug 44219).
      const select = field().setSelectionRange;
      field().setSelectionRange = function (...range) {
        select.apply(this, range);
        this.focus();
      };
      await draftIs("One draft");
      expect(selected()).toEqual([1, 4, "backward"]);
      expect(document.activeElement).toBe(elsewhere);
    });

    it("remembers each task's selection apart", async () => {
      await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-2", { task: task({ id: "task-2", number: 1640 }), timeline: notes.map((note) => ({ ...note, task_id: "task-2" })) });
      await mounted({ taskId: "task-2" });
      type(field(), "One draft");
      await comeBack();
      type(field(), "One draft");
      field().setSelectionRange(1, 4, "backward");
      await comeBack({ taskId: "task-2" });
      await draftIs("One draft");
      await settled();
      expect(selected().slice(0, 2)).toEqual([9, 9]);
      await comeBack();
      await draftIs("One draft");
      expect(selected()).toEqual([1, 4, "backward"]);
    });

    it("keeps the selection of a reader whose next visit ended before the draft was read", async () => {
      await mounted();
      type(field(), "One draft");
      field().setSelectionRange(1, 4, "backward");
      chat.dispose();
      document.body.innerHTML = '<div id="pane"></div>';
      host = document.querySelector("#pane");
      mount();
      await comeBack();
      await draftIs("One draft");
      expect(selected()).toEqual([1, 4, "backward"]);
    });
  });
});

it("shows only cached board metadata while the authoritative task is loading", async () => {
  await trackerCache.writeTasksRecord("dev-1", "proj-1", trackerCache.tasksRecord([
    task({ id: "cold", number: 42, title: "Cached title", body: "Private detail" }),
  ], columns()));
  mount({ taskId: "cold" });
  await vi.waitFor(() => expect(listed("tasks.get")).toHaveLength(1));
  await vi.waitFor(() => expect(host.querySelector("[data-task-chat-title]").textContent).toBe("Cached title"));
  expect(host.querySelector("[data-task-chat-crumb]").textContent).toContain("#42");
  expect(host.textContent).toContain("In progress");
  expect(host.textContent).not.toContain("Private detail");
  expect(send().disabled).toBe(true);
  expect(listed("tasks.read_through")).toHaveLength(0);
});

it.each([true, false])("retries failed unread history once between paints (success: %s)", async (recovers) => {
  carriesTimelinePaging = true;
  const over = { watched: true, unread_count: 2, read_through: comment(1).id };
  const window = { ...record(over, [comment(5, { body: "Head" })]), has_more: true, next_cursor: "older" };
  const { writeCached } = await import("../src/core/localCache.js");
  await writeCached(trackerCache.taskAddress("dev-1", "proj-1", "task-1"), window);
  const earlier = vi.fn(async () => {
    if (!recovers || earlier.mock.calls.length === 1) throw new Error("History unavailable");
    return { ...record(over, [comment(2, { body: "Missed history" })]), has_more: false };
  });
  call = vi.fn((method, params) => {
    if (method !== "tasks.get") return Promise.resolve({});
    return params.before ? earlier() : new Promise(() => {});
  });
  mount();
  await vi.waitFor(() => expect(earlier).toHaveBeenCalledTimes(2));
  if (recovers) {
    await vi.waitFor(() => expect(messages()).toContain("Missed history"));
  } else {
    for (let index = 0; index < 8; index++) chat.feedMoved();
    await new Promise((done) => setTimeout(done, 500));
    expect(earlier).toHaveBeenCalledTimes(2);
    host.querySelector("[data-task-chat-earlier]").click();
    await vi.waitFor(() => expect(earlier).toHaveBeenCalledTimes(3));
  }
});

it("shares automatic unread recovery when switching between task chat and the task page", async () => {
  carriesTimelinePaging = true;
  const over = { watched: true, unread_count: 2, read_through: comment(1).id };
  const window = { ...record(over, [comment(5, { body: "Head" })]), has_more: true, next_cursor: "older" };
  const local = await import("../src/core/localCache.js");
  await local.writeCached(trackerCache.taskAddress("dev-1", "proj-1", "task-1"), window);
  const earlier = vi.fn(async () => { throw new Error("History unavailable"); });
  call = vi.fn((method, params) => {
    if (method !== "tasks.get") return Promise.resolve({});
    return params.before ? earlier() : new Promise(() => {});
  });
  mount();
  await vi.waitFor(() => expect(earlier).toHaveBeenCalledTimes(1));
  chat.dispose();

  const { mountTaskPage } = await import("../src/core/trackerTaskPage.js");
  const page = mountTaskPage(host, {
    deviceId: "dev-1", projectId: "proj-1", projectKey: PROJECT_KEY, taskId: "task-1",
    callRpc: call, feed: () => feed, catalog: () => ({ providers: [] }), navigate() {},
  });
  try {
    await vi.waitFor(() => expect(earlier).toHaveBeenCalledTimes(2));
  } finally {
    page.dispose();
  }
  mount();
  await vi.waitFor(() => expect(messages()).toContain("Head"));
  await new Promise((done) => setTimeout(done, 500));
  expect(earlier).toHaveBeenCalledTimes(2);
  host.querySelector("[data-task-chat-earlier]").click();
  await vi.waitFor(() => expect(earlier).toHaveBeenCalledTimes(3));
});

it("fences an outstanding unread page when navigation leaves the task", async () => {
  carriesTimelinePaging = true;
  carriesWatching = true;
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  mockChatViewport();
  const over = { watched: true, unread_count: 2, read_through: comment(1).id };
  const window = { ...record(over, [comment(5, { body: "Head" })]), has_more: true, next_cursor: "older" };
  const local = await import("../src/core/localCache.js");
  await local.writeCached(trackerCache.taskAddress("dev-1", "proj-1", "task-1"), window);
  let release;
  call = vi.fn((method, params) => {
    if (method !== "tasks.get") return Promise.resolve({});
    if (params.before) return new Promise((done) => { release = done; });
    return new Promise(() => {});
  });
  mount();
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  chat.dispose();
  const nextComment = comment(9, { task_id: "next", body: "Already read on the next task" });
  await trackerCache.writeTaskRecord("dev-1", "proj-1", "next", {
    task: task({ id: "next", number: 1640, title: "Next task", watched: true, read_through: nextComment.id }),
    timeline: [nextComment],
  });
  mount({ taskId: "next" });
  release({ ...record(over, [comment(2, { body: "Late page" })]), has_more: false });
  await vi.waitFor(() => expect(host.querySelector("[data-task-chat-title]").textContent).toBe("Next task"));
  expect(messages()).toEqual([nextComment.body]);
  const saved = await trackerCache.readTaskRecord("dev-1", "proj-1", "task-1");
  expect(saved.next_cursor).toBe("older");
  expect(saved.timeline.map((row) => row.body)).toEqual(["Head"]);
  expect(saved.task.read_through).toBe(over.read_through);
  const next = await trackerCache.readTaskRecord("dev-1", "proj-1", "next");
  expect(next.task.read_through).toBe(nextComment.id);
  expect(listed("tasks.read_through")).toHaveLength(0);
});

describe("going to the comment behind an alert (#538)", () => {
  const over = { watched: true, unread_count: 0, read_through: comment(5).id };
  const page = (number, next) => ({ ...record(over, [comment(number, { body: `Note ${number}` })]), has_more: Boolean(next), next_cursor: next });
  const address = () => trackerCache.taskAddress("dev-1", "proj-1", "task-1");
  const target = (number) => [...host.querySelectorAll(".task-comment-target")].some((row) => row.id.endsWith(id("tc", number)));
  const go = () => host.querySelector("[data-alert-go]");
  const quote = () => host.querySelector("[data-alert-answer] [data-quote-jump]");
  beforeEach(() => { HTMLElement.prototype.scrollTo = vi.fn(); });
  afterEach(() => { delete HTMLElement.prototype.scrollTo; });

  async function cacheAlert(number, answered = false) {
    const { rememberAlertSupport, writeAlerts } = await import("../src/core/alertCache.js");
    await rememberAlertSupport("dev-1", { alerts: { v1: true } });
    const alert = alertOf({ source: { kind: "task", task_id: "task-1", number: 1639, comment_id: id("tc", number) },
      place: { project_id: "proj-1", task_ids: ["task-1"] } });
    if (answered) {
      alert.state = "answered";
      alert.resolution = { by: { kind: "user" }, text: "Today", at: comment(6).created_at };
    }
    await writeAlerts("dev-1", [alert]);
  }

  function mockPages(earlier, first = new Promise(() => {})) {
    carriesTimelinePaging = true;
    call = vi.fn((method, params) => {
      if (method !== "tasks.get") return Promise.resolve({});
      return params.before ? earlier(params.before) : first;
    });
  }

  async function openWith(number, earlier) {
    const { writeCached } = await import("../src/core/localCache.js");
    await writeCached(address(), page(5, "before-5"));
    await cacheAlert(number);
    mockPages(earlier);
    await mounted();
    await vi.waitFor(() => expect(go()?.hidden).toBe(false));
  }

  it("quotes a cached answer before its question loads and pages back on demand", async () => {
    const { writeCached } = await import("../src/core/localCache.js");
    await writeCached(address(), page(5, "before-5"));
    await cacheAlert(1, true);
    const earlier = vi.fn(async () => page(1, null));
    mockPages(earlier);
    const cached = await trackerCache.readTaskRecord("dev-1", "proj-1", "task-1");
    const firstCacheRead = Promise.withResolvers();
    vi.spyOn(trackerCache, "readTaskRecord").mockReturnValueOnce(firstCacheRead.promise);
    mount();
    await vi.waitFor(() => expect(quote()?.textContent).toContain("Which one?"));
    expect(messages()).toEqual([]);
    quote().click();
    expect(earlier).not.toHaveBeenCalled();
    firstCacheRead.resolve(cached);
    await vi.waitFor(() => expect(target(1)).toBe(true));
    expect(earlier).toHaveBeenCalledExactlyOnceWith("before-5");
    expect(host.querySelectorAll("[data-alert-answer]")).toHaveLength(1);
    expect(notifyError).not.toHaveBeenCalled();
  });

  async function openWithoutHistory(earlier, first) {
    const { deleteCached } = await import("../src/core/localCache.js");
    await deleteCached([address()]);
    await cacheAlert(1, true);
    mockPages(earlier, first.promise);
    mount();
    await vi.waitFor(() => expect(quote()).not.toBeNull());
    await vi.waitFor(() => expect(listed("tasks.get")).toHaveLength(1));
    quote().click();
  }

  it("waits for the first history page when only the answer is cached", async () => {
    const first = Promise.withResolvers();
    const earlier = vi.fn(async () => page(1, null));
    await openWithoutHistory(earlier, first);
    expect(earlier).not.toHaveBeenCalled();
    expect(notifyError).not.toHaveBeenCalled();
    first.resolve(page(5, "before-5"));
    await vi.waitFor(() => expect(target(1)).toBe(true));
    expect(earlier).toHaveBeenCalledExactlyOnceWith("before-5");
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("reports a failed first history read without saying the question is missing", async () => {
    const first = Promise.withResolvers();
    const earlier = vi.fn();
    await openWithoutHistory(earlier, first);
    first.reject(new Error("History unavailable"));
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalledExactlyOnceWith("Could not read this task", "History unavailable"));
    expect(earlier).not.toHaveBeenCalled();
  });

  it("drops a quote jump when the chat closes during the first history read", async () => {
    const first = Promise.withResolvers();
    const earlier = vi.fn();
    await openWithoutHistory(earlier, first);
    chat.dispose();
    first.resolve(page(5, "before-5"));
    expect(await trackerCache.readTaskRecord("dev-1", "proj-1", "task-1")).toBeNull();
    expect(earlier).not.toHaveBeenCalled();
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("reads earlier pages until it is there", async () => {
    const earlier = vi.fn(async (before) => (before === "before-5" ? page(3, "before-3") : page(1, null)));
    await openWith(1, earlier);
    go().click();
    expect(go().getAttribute("aria-busy")).toBe("true");
    await vi.waitFor(() => expect(target(1)).toBe(true));
    expect(earlier.mock.calls.map(([before]) => before)).toEqual(["before-5", "before-3"]);
    await vi.waitFor(() => expect(go().hasAttribute("aria-busy")).toBe(false));
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("says it is not there once the whole history is read", async () => {
    await openWith(2, async () => page(3, null));
    go().click();
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalledExactlyOnceWith("Could not find that comment", ""));
  });

  it("says only that the history could not be read when that is why", async () => {
    await openWith(1, async () => { throw new Error("History unavailable"); });
    go().click();
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalledExactlyOnceWith("Could not load earlier messages", "History unavailable"));
    await vi.waitFor(() => expect(go().hasAttribute("aria-busy")).toBe(false));
    expect(notifyError).toHaveBeenCalledTimes(1);
  });
});
