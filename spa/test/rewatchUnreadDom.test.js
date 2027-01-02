// @vitest-environment jsdom
// Watching a task again starts a new watch, so what the last one left unread
// must not show while the computer has still to answer (#2235).
import { mockTaskViewport, useTaskViewport } from "./taskViewportFixture.js";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { columns, comment, task as wireTask } from "./trackerWireFixture.js";

vi.mock("../src/core/changeEvents.js", () => ({
  onBridgeGreeted: () => () => {},
  bridgeApiVersion: () => "1.29.0",
  bridgeCapabilities: () => ({ changes: { subscriptions: true, kinds: ["tasks"] }, tasks: { watching: true } }),
  watchChanges: () => ({ dispose() {} }),
}));
vi.mock("../src/core/deviceReconnect.js", () => ({
  deviceSession: () => null,
  deviceWatch: () => ({ away: () => false, reconnecting: () => false, moved: () => () => {} }),
}));
vi.mock("../src/core/notify.js", () => ({ notifyError: vi.fn() }));

const scope = { deviceId: "rewatch-device", projectId: "proj-1" };
const taskId = "rewatch-task";
const project = { id: scope.projectId, project_id: scope.projectId, deviceId: scope.deviceId,
  projectKey: `${scope.deviceId}/${scope.projectId}`, name: "Build" };
const WAIT = { timeout: 4000, interval: 10 };
const said = (id) => comment({ id, task_id: taskId, author: { kind: "agent", agent_id: "agent" }, body: `Said ${id}` });

let bridge, tracker, content, previews, surfaces, held;
const host = (name) => document.querySelector(`#${name}`);
const shown = {
  list: () => Number(host("pane").querySelector(".task-unread")?.textContent || 0),
  inbox: () => Number(host("inbox").querySelector("[data-unread]")?.dataset.unread || 0),
};
/** Where the page draws its Unread line, which marks this visit's start. */
const unreadLine = () => host("page").querySelector(".task-unread-line")?.nextElementSibling?.id;
const watchButton = () => host("page").querySelector(".rail-watch");
const calls = (method) => bridge.call.mock.calls.filter(([name]) => name === method).length;

/** The computer: its one task, answered as `tasks.get` and the verbs do. */
function createBridge() {
  const state = { refuse: null, hold: null, page: {}, timeline: ["tc-16", "tc-17", "tc-18"].map(said),
    task: wireTask({ id: taskId, project_id: scope.projectId, number: 35, title: "Watched again", status: "ready",
      assignee: { kind: "user" }, watched: true, read_through: "tc-10", watch_started_after: "te-15",
      unread_count: 3, unread_mentions: 0, unread_agent_comments: 3, attachments: [], updated_at: "2026-10-30T12:00:00Z" }) };
  const change = (fields) => {
    const { unread_count, unread_mentions, unread_agent_comments, watch_started_after, ...rest } = state.task;
    state.task = { ...rest, ...fields };
  };
  const verbs = {
    "tasks.get": () => {},
    "tasks.unwatch": () => change({ watched: false }),
    "tasks.watch": () => change({ watched: true, watch_started_after: "te-90",
      unread_count: 0, unread_mentions: 0, unread_agent_comments: 0 }),
    "tasks.read_through": ({ event_id }) => { state.task = { ...state.task, read_through: event_id,
      ...(state.task.watched ? { unread_count: 0, unread_mentions: 0, unread_agent_comments: 0 } : {}) }; },
  };
  state.call = vi.fn(async (method, params) => {
    if (!verbs[method]) return new Promise(() => {});
    if (state.refuse === method) throw new Error("the bridge said no");
    if (state.hold === method) await new Promise((resolve) => { held = resolve; });
    verbs[method](params);
    return { task: state.task, timeline: state.timeline, ...state.page };
  });
  return state;
}

/** Notes which surface has read the row of a watch still waiting for its answer. */
async function observePreviews() {
  const display = await import("../src/core/taskUnreadDisplay.js");
  const create = display.createTaskUnreadDisplayOwner;
  vi.spyOn(display, "createTaskUnreadDisplayOwner").mockImplementation((options) => {
    const owner = create(options);
    return { ...owner, preview(task, detail) {
      const total = owner.preview(task, detail);
      previews.push({ consumer: options.consumer, total, waiting: Boolean(task.watched && task.__task_watch_intent) });
      return total;
    } };
  });
}

// The first load of these modules is not part of any one case's time.
beforeAll(async () => {
  await Promise.all([import("../src/core/trackerTasksPane.js"), import("../src/core/trackerTaskPage.js"),
    import("../src/core/watchedTaskFollower.js"), import("../src/core/taskWaitingOnCache.js")]);
}, 60_000);

beforeEach(async () => {
  vi.resetModules();
  mockTaskViewport();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = '<div id="pane"></div><div id="inbox"></div><div id="page"></div>';
  useTaskViewport(host("page"));
  bridge = createBridge(); previews = []; surfaces = {}; held = null;
  tracker = await import("../src/core/trackerCache.js");
  content = await import("../src/core/taskContentAuthority.js");
  await observePreviews();
});
afterEach(() => {
  for (const name of Object.keys(surfaces)) leave(name);
  held?.();
  vi.restoreAllMocks();
});

/** The cached list and task, as a sync writes them. */
async function publish({ detail = bridge.task } = {}) {
  const { deviceId, projectId } = scope;
  const detailRead = await content.captureTaskContentRead(tracker.taskAddress(deviceId, projectId, taskId), { revalidate: "full" });
  await tracker.writeTaskRecord(deviceId, projectId, taskId, { ...tracker.taskRecord(detail, bridge.timeline), ...bridge.page }, { contentRead: detailRead });
  const listRead = await content.captureTaskContentRead(tracker.tasksAddress(deviceId, projectId), { revalidate: "full" });
  await tracker.writeTasksRecord(deviceId, projectId, tracker.tasksRecord([bridge.task], columns(), listRead.readOrder), { contentRead: listRead });
}

const wiring = { ...scope, projectKey: project.projectKey, catalog: () => ({ providers: [] }),
  feed: () => ({ items: [], workspaces: [], projects: [] }) };
const mounts = {
  async pane() {
    const { mountTasksPane } = await import("../src/core/trackerTasksPane.js");
    return mountTasksPane(host("pane"), { ...wiring, projectName: project.name, callRpc: bridge.call });
  },
  async inbox() {
    const { writeCached } = await import("../src/core/localCache.js");
    const { followWatchedTasks } = await import("../src/core/watchedTaskFollower.js");
    for (const [kind, value] of [["projects", [project]], ["workspaces", []],
      ["feed", { projects: [project], workspaces: [], runs: [], items: [] }]]) {
      await writeCached({ deviceId: scope.deviceId, entityId: "", kind }, value);
    }
    const row = (entry) => `<i data-unread="${entry.unreadCount}"></i>`;
    const follower = followWatchedTasks({ onChange: () => {
      host("inbox").innerHTML = follower.entries().map((entry) => follower.renderEntry(entry, () => row(entry))).join("");
    } });
    follower.follow([project]);
    return follower;
  },
  async page() {
    const { mountTaskPage } = await import("../src/core/trackerTaskPage.js");
    return mountTaskPage(host("page"), { ...wiring, taskId, callRpc: bridge.call });
  },
};
const open = async (name) => { surfaces[name] = await mounts[name](); };
function leave(name) {
  surfaces[name]?.dispose();
  delete surfaces[name];
  host(name).replaceChildren();
}

async function pressWatch(method, watching) {
  const before = calls(method);
  watchButton().click();
  await vi.waitFor(() => {
    expect(calls(method)).toBe(before + 1);
    expect(watchButton().getAttribute("aria-pressed")).toBe(String(watching));
  }, WAIT);
}
const settled = async () => {
  const { taskMutationsPending } = await import("../src/core/taskMutationFence.js");
  await vi.waitFor(() => expect(taskMutationsPending(scope.deviceId)).toBe(0), WAIT);
};

/** Three unread on both lists, and saved there for the next visit. */
async function showThreeUnread() {
  const { readCached } = await import("../src/core/localCache.js");
  const { taskWatchIntentAddress } = await import("../src/core/taskReadOrder.js");
  await open("pane"); await open("inbox");
  await vi.waitFor(async () => {
    expect([shown.list(), shown.inbox()]).toEqual([3, 3]);
    const saved = (await readCached(taskWatchIntentAddress(scope, taskId)))?.value?.task_unread_display;
    expect([saved?.["tasks-pane"]?.total, saved?.inbox?.total]).toEqual([3, 3]);
  }, WAIT);
}

/** Stop watching from the Inbox row, as its menu does. */
async function unwatchElsewhere() {
  const watch = await import("../src/core/taskWatchAuthority.js");
  const owner = await watch.beginTaskWatchMutation(scope, taskId, { watched: false });
  const contentRead = await content.captureTaskContentRead(scope);
  const answer = await bridge.call("tasks.unwatch", { task_id: taskId });
  await watch.settleTaskWatchMutation(owner, { answer, contentRead });
}

/** Opening the task reads all of it. */
async function readOnPage() {
  await open("page");
  await vi.waitFor(() => expect(bridge.task.read_through).toBe("tc-18"), WAIT);
  await settled();
}

/** An agent comments, and a sync brings it. */
async function hear(id) {
  bridge.timeline = [...bridge.timeline, said(id)];
  const counted = bridge.task.watched ? bridge.timeline.filter((one) => one.id > "tc-90").length : undefined;
  bridge.task = { ...bridge.task, updated_at: `2026-10-30T12:${id.slice(-2) % 60}:00Z`,
    ...(counted === undefined ? {} : { unread_count: counted, unread_agent_comments: counted }) };
  await publish();
}

const waitingPreviews = (consumer) => previews.filter((one) => one.consumer === consumer && one.waiting);
async function paintedWhileWaiting(expected) {
  await vi.waitFor(() => {
    for (const consumer of ["tasks-pane", "inbox"]) expect(waitingPreviews(consumer).at(-1)?.total).toBe(expected);
  }, WAIT);
}

it.each([
  ["stay open", []],
  ["are reopened after the press", ["pane", "inbox"]],
])("keeps the count at 0 until Watch is answered when the lists %s", async (_name, closed) => {
  await publish();
  await showThreeUnread();
  closed.forEach(leave);
  await unwatchElsewhere();
  await readOnPage();
  bridge.hold = "tasks.watch";
  previews.length = 0;
  const line = unreadLine();
  await pressWatch("tasks.watch", true);
  for (const name of closed) await open(name);
  await vi.waitFor(() => {
    for (const consumer of ["tasks-pane", "inbox"]) expect(waitingPreviews(consumer)).not.toHaveLength(0);
  }, WAIT);
  await vi.waitFor(() => expect(host("pane").querySelector("[data-task]")).not.toBeNull(), WAIT);
  expect({ list: shown.list(), inbox: shown.inbox(), line: unreadLine() }).toEqual({ list: 0, inbox: 0, line });
  held(); held = null;
  await settled();
  await publish();
  await vi.waitFor(() => expect(previews.at(-1)?.waiting).toBe(false), WAIT);
  expect(previews.filter((one) => one.total !== 0)).toEqual([]);
  expect({ list: shown.list(), inbox: shown.inbox(), line: unreadLine() }).toEqual({ list: 0, inbox: 0, line });
});

it.each([
  ["a whole timeline", false],
  ["only the newest page of a timeline", true],
])("counts only comments that come after the press, with %s cached", async (_name, has_more) => {
  bridge.page = { has_more };
  await publish();
  await showThreeUnread();
  await bridge.call("tasks.read_through", { event_id: "tc-18" });
  await bridge.call("tasks.unwatch");
  await publish();
  await hear("tc-30");
  const watch = await import("../src/core/taskWatchAuthority.js");
  const owner = await watch.beginTaskWatchMutation(scope, taskId, { paintReplicas: true });
  const contentRead = await content.captureTaskContentRead(scope);
  await paintedWhileWaiting(0);
  expect([shown.list(), shown.inbox()]).toEqual([0, 0]);
  await bridge.call("tasks.watch", { task_id: taskId });
  await hear("tc-95");
  await paintedWhileWaiting(1);
  await vi.waitFor(() => expect([shown.list(), shown.inbox()]).toEqual([1, 1]), WAIT);
  previews.length = 0;
  await watch.settleTaskWatchMutation(owner, { answer: await bridge.call("tasks.get"), contentRead });
  await publish();
  await vi.waitFor(() => expect(previews.at(-1)?.waiting).toBe(false), WAIT);
  expect(previews.filter((one) => one.total !== 1)).toEqual([]);
  expect([shown.list(), shown.inbox()]).toEqual([1, 1]);
});

it("leaves a comment from before the press uncounted once Watch is answered", async () => {
  await publish();
  await showThreeUnread();
  await unwatchElsewhere();
  await readOnPage();
  leave("page");
  await hear("tc-30");
  previews.length = 0;
  const watch = await import("../src/core/taskWatchAuthority.js");
  const owner = await watch.beginTaskWatchMutation(scope, taskId, { paintReplicas: true });
  const contentRead = await content.captureTaskContentRead(scope);
  await paintedWhileWaiting(0);
  await watch.settleTaskWatchMutation(owner, { answer: await bridge.call("tasks.watch", { task_id: taskId }), contentRead });
  await publish();
  await vi.waitFor(() => expect(previews.at(-1)?.waiting).toBe(false), WAIT);
  expect(previews.filter((one) => one.total !== 0)).toEqual([]);
  expect([shown.list(), shown.inbox()]).toEqual([0, 0]);
});

it("puts the count back when neither pressing Watch off nor on again was saved", async () => {
  // The cached timeline is behind the list and holds nothing unread: only the
  // count that was shown says 3.
  bridge.timeline = [said("tc-09")];
  bridge.hold = "tasks.get";
  await publish({ detail: { ...bridge.task, updated_at: "2026-10-30T11:00:00Z" } });
  await showThreeUnread();
  const watch = await import("../src/core/taskWatchAuthority.js");
  const off = await watch.beginTaskWatchMutation(scope, taskId, { paintReplicas: true });
  await vi.waitFor(() => expect(shown.list()).toBe(0), WAIT);
  const on = await watch.beginTaskWatchMutation(scope, taskId, { paintReplicas: true });
  await paintedWhileWaiting(0);
  await watch.settleTaskWatchMutation(off, { rollback: true });
  await watch.settleTaskWatchMutation(on, { rollback: true });
  await vi.waitFor(() => expect([shown.list(), shown.inbox()]).toEqual([3, 3]), WAIT);
});
