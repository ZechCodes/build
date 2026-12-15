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

import { columns, comment as wireComment, event as wireEvent, task as wireTask } from "./trackerWireFixture.js";

let watchers = [];
let carriesWatching = false;
vi.mock("../src/core/changeEvents.js", () => ({
  onBridgeGreeted: () => () => {},
  bridgeCapabilities: () => ({
    changes: { subscriptions: true, kinds: ["tasks"] },
    tasks: { attachments: true, watching: carriesWatching },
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

  it("advances speaker and day labels in place when a hidden conversation returns", async () => {
    const at = new Date(2026, 7, 21, 23, 58);
    const now = vi.spyOn(Date, "now").mockReturnValue(at.getTime());
    await writeRecord({}, [comment(2, { created_at: at.toISOString(), body: "Late note." })]);
    await mounted();
    const clock = host.querySelector("time[data-chat-clock]");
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

  it("says so when the task has no conversation yet", async () => {
    await writeRecord({}, []);
    mount();
    await vi.waitFor(() => expect(host.querySelector("[data-task-chat-empty]").hidden).toBe(false));
    expect(host.querySelectorAll(".task-chat-item")).toHaveLength(0);
  });
});

describe("header", () => {
  it("shows the way back and the breadcrumb in a single panel, and neither in two columns", async () => {
    await mounted();
    const single = [...host.querySelectorAll("[data-task-chat-single]")];
    expect(host.dataset.header).toBe("single");
    expect(single.every((element) => !element.hidden)).toBe(true);
    expect(host.querySelector("[data-task-chat-back-label]").textContent).toBe("Inbox");
    chat.setHeader("compact");
    expect(host.dataset.header).toBe("compact");
    expect(single.every((element) => element.hidden)).toBe(true);
    expect(host.querySelector("[data-task-chat-open]").hidden).toBe(false);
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
    host.querySelector("[data-task-chat-open]").click();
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
    await mounted();
    await new Promise((done) => setTimeout(done, 40));
    expect(marks()).toEqual([]);
  });
});

describe("replying", () => {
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
