/** @vitest-environment jsdom */
// One task's page: the task, the timeline of comments and events interleaved,
// the composer, and the controls for editing the task.
//
// Every metadata control writes ONE field through the smallest verb that says what
// it means. The page never sends a whole record.

import { mockTaskViewport, useTaskViewport } from "./taskViewportFixture.js";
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

import { columns, comment, event, task } from "./trackerWireFixture.js";
import { called, holds, painted } from "./waits.js";
import { chooseTaskAction, openTaskInfo, taskAction } from "./taskHeaderControls.js";
import tasksGetFixture from "../../fixtures/api/v1/tasks.get.json";
import { removeTile, tileName, tileNote } from "./composerTiles.js";

let watchers = [];
// The real module refuses a registration that names a cadence — nothing in
// this client polls — so this stand-in refuses one too. A poll creeping back
// into a surface fails here rather than only in a browser.
const RETIRED = ["intervalMs", "keepPolling", "catchUpOnVisible"];
vi.mock("../src/core/changeEvents.js", () => ({
  onBridgeGreeted: () => () => {},
  // The greeting says which kinds a bridge carries; a stand-in that
  // answers none would have the sync layer ask for none of the new ones.
  bridgeCapabilities: () => ({
    changes: { subscriptions: true, kinds: carriedKinds },
    // #57: whether this bridge can carry files on a task.
    tasks: { attachments: carriesAttachments, watching: carriesWatching, timelinePaged: carriesTimelinePaging },
  }),
  watchChanges: (registration) => {
    const named = RETIRED.filter((option) => option in registration);
    if (named.length) throw new TypeError(`watchChanges does not poll: remove ${named.join(", ")}`);
    const watcher = { ...registration, disposed: false };
    if (typeof watcher.kinds === "function") watcher.kinds = watcher.kinds();
    watchers.push(watcher);
    return { dispose: () => { watcher.disposed = true; } };
  },
}));

/** What this device's greeting says its subscriptions carry. A case naming a
 *  shorter list is an older bridge answering, not another machine. */
const EVERY_KIND = ["state", "thread", "git", "files", "terminals", "tasks"];
let carriedKinds = EVERY_KIND;
/** Whether the bridge under test has `tasks.attach` (1.8). */
let carriesAttachments = true;
let carriesWatching = false;
let carriesTimelinePaging = false;

const notifyError = vi.fn();
vi.mock("../src/core/notify.js", () => ({ notifyError: (...args) => notifyError(...args) }));

/** The machine this page is reading, as core/transientRead.js asks about it.
 *  A case moves it; `reconnect()` is the session coming back. */
let away = true;
let reconnecting = true;
let movedListeners = new Set();
let currentSession = null;
vi.mock("../src/core/deviceReconnect.js", () => ({
  deviceSession: () => currentSession,
  deviceWatch: () => ({
    away: () => away,
    reconnecting: () => reconnecting,
    moved: (fn) => {
      movedListeners.add(fn);
      return () => movedListeners.delete(fn);
    },
  }),
}));

const reconnect = async () => {
  away = false;
  reconnecting = false;
  [...movedListeners].forEach((fn) => fn());
  await flush();
};

const openAssigneePicker = vi.fn(() => ({ close: vi.fn(), setCatalog: vi.fn() }));
vi.mock("../src/core/trackerAssigneePicker.js", () => ({
  openAssigneePicker: (...args) => openAssigneePicker(...args),
}));

const PROJECT_KEY = "dev-1|proj-1";

const feed = {
  workspaces: [{ id: "ws-1", workspace_id: "ws-1", name: "wire-facade", projectKey: PROJECT_KEY, entity_id: "run-1" }],
  items: [{ kind: "branch", projectKey: PROJECT_KEY, run_id: "run-1", agents: [{ id: "agent-1", ordinal: 1 }] }],
};

const TIMELINE = [
  event({ id: "te-1", kind: "created", at: "2026-08-21T10:00:00Z" }),
  comment({ id: "tc-1", created_at: "2026-08-21T10:01:00Z", body: "This reproduces on a phone too." }),
  event({
    id: "te-2", kind: "moved", at: "2026-08-21T10:02:00Z",
    actor: { kind: "agent", agent_id: "agent-1" }, payload: { from: "backlog", to: "in_progress" },
  }),
  comment({ id: "tc-2", created_at: "2026-08-21T10:03:00Z", author: { kind: "agent", agent_id: "agent-1" }, body: "On it." }),
];

let host, call, page, trackerCache, mountTaskPage;
/** A write this bridge refuses, set by the case that wants one. The caller is
 *  captured at mount, so a case cannot hand over a new `call` afterwards. */
let refuses = null;

const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((done) => setTimeout(done, 0));
};

const answerFor = (over = {}, timeline = TIMELINE) => ({
  task: task({ id: "task-1", project_id: "proj-1", number: 12, status: "in_progress", ...over }),
  timeline,
});

const mount = async (over = {}, { waitForPaint = true } = {}) => {
  page = mountTaskPage(host, {
    projectId: "proj-1",
    deviceId: "dev-1",
    projectKey: PROJECT_KEY,
    taskId: "task-1",
    callRpc: call,
    catalog: () => ({ providers: [] }),
    refreshCatalog: async () => ({ providers: [] }),
    feed: () => feed,
    navigate: vi.fn(),
    ...over,
  });
  if (waitForPaint) await flush();
  return page;
};

const listed = (method) => call.mock.calls.filter(([name]) => name === method);

/** What each timeline row SAYS: who and what, without the avatar's initial or
 *  the time beside it — those are marks, not the sentence. */
const entries = () =>
  [...host.querySelectorAll(".task-entry")].map((row) => {
    const who = row.querySelector(".task-entry-head strong")?.textContent || "";
    const said = row.querySelector(".task-comment-body")?.textContent;
    return said === undefined
      ? row.querySelector(".task-event-text").textContent.replace(/\s+/g, " ").trim()
      : `${who} ${said}`.trim();
  });

beforeEach(async () => {
  mockTaskViewport();
  vi.resetModules();
  durable.owns = false; durable.wake.mockClear(); durable.release.mockClear(); durable.register.mockClear();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  watchers = [];
  carriedKinds = EVERY_KIND;
  carriesAttachments = true;
  carriesWatching = false;
  carriesTimelinePaging = false;
  away = true;
  reconnecting = true;
  movedListeners = new Set();
  currentSession = null;
  notifyError.mockClear();
  openAssigneePicker.mockClear();
  feed.workspaces = [{ id: "ws-1", workspace_id: "ws-1", name: "wire-facade", projectKey: PROJECT_KEY, entity_id: "run-1" }];
  feed.items = [{ kind: "branch", projectKey: PROJECT_KEY, run_id: "run-1", agents: [{ id: "agent-1", ordinal: 1 }] }];
  document.body.innerHTML = '<div id="pane"></div>';
  host = document.querySelector("#pane");
  useTaskViewport(host);
  host.scrollTo = vi.fn();
  trackerCache = await import("../src/core/trackerCache.js");
  ({ mountTaskPage } = await import("../src/core/trackerTaskPage.js"));
  await trackerCache.writeTasksRecord("dev-1", "proj-1", { tasks: [], columns: columns() });
  refuses = null;
  call = vi.fn(async (method) => {
    if (refuses?.method === method) throw new Error(refuses.message);
    return method === "tasks.get" ? answerFor() : {};
  });
});

it("repaints a stalled header and its timeline from the cache while the device is away", async () => {
  const at = "2026-08-21T12:00:00Z";
  const clearAt = "2026-08-21T12:02:00Z";
  const stalled = event({ id: "te-stalled", at, kind: "stalled", actor: { kind: "build" }, payload: { idle_secs: 7200 } });
  const cleared = event({ id: "te-clear", at: clearAt, kind: "stall_cleared", actor: { kind: "build" } });
  await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", answerFor({ stalled: at, updated_at: at }, [stalled]));
  call = vi.fn(() => new Promise(() => {}));
  await mount();
  const marker = () => host.querySelector(".task-page-head .task-stalled");
  expect(marker()?.textContent).toBe("Stalled");
  expect(entries()).toEqual(["Build recorded no agent activity for 2h"]);
  await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", answerFor({ updated_at: clearAt }, [stalled, cleared]));
  await vi.waitFor(() => expect(marker()).toBeNull());
  expect(entries()).toEqual(["Build recorded no agent activity for 2h", "Build cleared the stalled marker"]);
});

it("paints cached history before a bounded open read and prepends older pages on demand", async () => {
  carriesTimelinePaging = true;
  const local = await import("../src/core/localCache.js");
  const detail = trackerCache.taskAddress("dev-1", "proj-1", "task-1");
  const cached = { ...answerFor({}, TIMELINE.slice(2)), has_more: true, next_cursor: "before-new" };
  await local.writeCached(detail, cached);
  let release;
  const head = new Promise((resolve) => { release = resolve; });
  call = vi.fn(async (method, params) => {
    if (method !== "tasks.get") return {};
    if (params.before) return { ...answerFor({ title: "Older reply cannot replace the task" }, TIMELINE.slice(0, 2)), has_more: false, next_cursor: null };
    return head;
  });
  await mount();
  expect(entries().join(" ")).toContain("On it.");
  expect(host.querySelector(".task-page-title").textContent).toBe(cached.task.title);
  expect(listed("tasks.get")[0][1]).toEqual({ task_id: "task-1", timeline_paged: true, limit: 50 });
  expect(listed("tasks.get")).toHaveLength(1);
  release(cached);
  await flush();
  host.querySelector("[data-task-timeline-older]").click();
  await flush();
  expect(listed("tasks.get")[1][1]).toEqual({ task_id: "task-1", timeline_paged: true, limit: 50, before: "before-new" });
  expect(entries()).toHaveLength(4);
  expect(entries().join(" ")).toContain("This reproduces on a phone too.");
  expect(host.querySelector(".task-page-title").textContent).toBe(cached.task.title);
  expect(host.querySelector("[data-task-timeline-older]")).toBeNull();
  expect((await local.readCached(detail)).value.timeline.map((row) => row.id)).toEqual(TIMELINE.map((row) => row.id));
});

it.each([false, true])("loads missing unread entries from older history (first page fails: %s)", async (fails) => {
  carriesTimelinePaging = true;
  carriesWatching = true;
  const timeline = [
    event({ id: "te-00", kind: "created", at: "2026-08-21T10:00:00Z" }),
    ...[1, 2, 3].map((index) => comment({ id: `tc-0${index}`, author: { kind: "agent", agent_id: "agent-1" },
      created_at: `2026-08-21T10:0${index}:00Z` })),
  ];
  const taskFields = { watched: true, read_through: "te-00", unread_count: 3 };
  const cached = { ...answerFor(taskFields, timeline.slice(-1)), has_more: true, next_cursor: "unread-older" };
  await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", cached);
  let release;
  const older = new Promise((resolve) => { release = resolve; });
  let attempt = 0;
  call = vi.fn((method, params) => {
    if (method === "tasks.read_through") return Promise.resolve({});
    if (method === "tasks.get" && params.before) {
      if (++attempt === 1 && fails) return Promise.reject(new Error("Temporary history failure"));
      return older;
    }
    return new Promise(() => {});
  });
  await mount({}, { waitForPaint: false });
  const pending = () => listed("tasks.get").filter(([, params]) => params.before);
  await called(call, () => pending().length > 0);
  expect(pending()).toHaveLength(1);
  expect(pending()[0][1].before).toBe("unread-older");
  expect(host.querySelector(".task-unread-line")).toBeNull();
  expect(listed("tasks.read_through")).toHaveLength(0);

  if (fails) await vi.waitFor(() => expect(pending()).toHaveLength(2));
  release({ ...answerFor(taskFields, timeline.slice(0, -1)), has_more: false, next_cursor: null });
  await painted(holds(() => expect(host.querySelector(".task-unread-line")?.nextElementSibling?.id).toBe("comment-tc-01")), host);
  expect(pending()).toHaveLength(fails ? 2 : 1);
});

it("upgrades a cached legacy-shaped head and loads its second page from Older history", async () => {
  carriesTimelinePaging = true;
  const local = await import("../src/core/localCache.js");
  const address = trackerCache.taskAddress("dev-1", "proj-1", "task-1");
  const cached = { ...answerFor({}, TIMELINE.slice(2)), has_more: true };
  await local.writeCached(address, cached);
  let release;
  const head = new Promise((resolve) => { release = resolve; });
  call = vi.fn(async (method, params) => {
    if (method !== "tasks.get") return {};
    return params.before ? { ...answerFor({}, TIMELINE.slice(0, 2)), has_more: false,
      next_cursor: null, timeline_incarnation: "store-one" } : head;
  });
  await mount();
  expect(entries().join(" ")).toContain("On it.");
  expect(host.querySelector("[data-task-timeline-older]")).toBeNull();
  release({ ...cached, next_cursor: "before-upgraded", timeline_incarnation: "store-one" });
  await vi.waitFor(() => expect(host.querySelector("[data-task-timeline-older]")).not.toBeNull());
  host.querySelector("[data-task-timeline-older]").click();
  await vi.waitFor(() => expect(entries()).toHaveLength(4));
  expect(listed("tasks.get").map(([, params]) => params)).toEqual([
    { task_id: "task-1", timeline_paged: true, limit: 50 },
    { task_id: "task-1", timeline_paged: true, limit: 50, before: "before-upgraded" },
  ]);
  expect((await local.readCached(address)).value.timeline.map((row) => row.id)).toEqual(TIMELINE.map((row) => row.id));
  expect(host.querySelector("[data-task-timeline-older]")).toBeNull();
  expect(notifyError).not.toHaveBeenCalled();
});

it("retains cached history and continuation when an older page fails", async () => {
  carriesTimelinePaging = true;
  call = vi.fn(async (method, params) => {
    if (method !== "tasks.get") return {};
    if (params.before) throw new Error("History unavailable");
    return { ...answerFor({}, TIMELINE.slice(2)), has_more: true, next_cursor: "before-new" };
  });
  await mount();
  host.querySelector("[data-task-timeline-older]").click();
  await flush();
  expect(entries()).toHaveLength(2);
  expect(host.querySelector("[data-task-timeline-older]")).not.toBeNull();
  expect(notifyError).toHaveBeenCalledWith("Could not load older history", "History unavailable");
});

it("continues after replacing a refused foreign Older cursor on the same click", async () => {
  carriesTimelinePaging = true;
  const cached = { ...answerFor({}, TIMELINE.slice(2)), has_more: true, next_cursor: "foreign-before", timeline_incarnation: "old-store" };
  let release;
  const replacement = new Promise((resolve) => { release = resolve; });
  let first = true;
  call = vi.fn(async (method, params) => {
    if (method !== "tasks.get") return {};
    if (params.before === "current-before") return { ...cached, timeline: TIMELINE.slice(0, 2),
      timeline_incarnation: "new-store", next_cursor: "earlier-before" };
    if (params.before) throw Object.assign(new Error("invalid task timeline cursor; read newest page again"), {
      code: "invalid_params", details: { reason: "task_timeline_cursor_invalid" },
    });
    if (first) { first = false; return cached; }
    return replacement;
  });
  await mount();
  host.querySelector("[data-task-timeline-older]").click();
  await vi.waitFor(() => expect(listed("tasks.get")).toHaveLength(3));
  expect(entries().join(" ")).toContain("On it.");
  expect(notifyError).not.toHaveBeenCalled();
  release({ ...cached, timeline_incarnation: "new-store", next_cursor: "current-before" });
  await vi.waitFor(() => expect(entries()).toHaveLength(4));
  expect((await trackerCache.readTaskRecord("dev-1", "proj-1", "task-1")).next_cursor).toBe("earlier-before");
  expect(notifyError).not.toHaveBeenCalled();
});

it("seeks a routed older comment into a bounded separate section while retaining newest history", async () => {
  carriesTimelinePaging = true;
  const newest = { ...answerFor({}, TIMELINE.slice(2)), has_more: true, next_cursor: "before-new", timeline_incarnation: "store-one" };
  const anchor = { ...answerFor({}, TIMELINE.slice(0, 2)), has_more: false, next_cursor: null, timeline_incarnation: "store-one" };
  call = vi.fn(async (method, params) => method === "tasks.get" ? params.timeline_anchor ? anchor : newest : {});
  await mount({ commentId: "tc-1" });
  await vi.waitFor(() => expect(host.querySelector("#comment-tc-1")?.classList.contains("task-comment-target")).toBe(true));
  expect(listed("tasks.get").some(([, params]) => params.timeline_anchor === "tc-1")).toBe(true);
  expect(host.querySelector("[data-task-history-gap]")).not.toBeNull();
  expect(entries().join(" ")).toContain("On it.");
  const saved = await trackerCache.readTaskRecord("dev-1", "proj-1", "task-1");
  expect(saved.next_cursor).toBe("before-new");
  expect(saved.timeline).toEqual(newest.timeline);
});

it("seeks an unloaded reply parent only when the reader presses its quote", async () => {
  carriesTimelinePaging = true;
  const newest = { ...answerFor({}, [{ ...TIMELINE.at(-1), reply_to: "tc-1" }]), has_more: true, next_cursor: "before-new", timeline_incarnation: "store-one" };
  const anchor = { ...answerFor({}, TIMELINE.slice(0, 2)), has_more: false, next_cursor: null, timeline_incarnation: "store-one" };
  call = vi.fn(async (method, params) => method === "tasks.get" ? params.timeline_anchor ? anchor : newest : {});
  await mount();
  expect(listed("tasks.get")).toHaveLength(1);
  host.querySelector(".reply-quote").click();
  await vi.waitFor(() => expect(host.querySelector("#comment-tc-1")?.classList.contains("task-comment-target")).toBe(true));
  expect(listed("tasks.get").filter(([, params]) => params.timeline_anchor === "tc-1")).toHaveLength(1);
  expect(host.querySelector("[data-task-history-gap]")).not.toBeNull();
});

it("retains the newer reply anchor when two seek responses arrive in reverse order", async () => {
  carriesTimelinePaging = true;
  const held = { ...answerFor({}, [
    comment({ id: "tc-90", body: "First reply", reply_to: "tc-old-one" }),
    comment({ id: "tc-91", body: "Second reply", reply_to: "tc-old-two" }),
  ]), has_more: true, next_cursor: "before-new", timeline_incarnation: "store-one" };
  const releases = new Map();
  call = vi.fn(async (method, params) => {
    if (method !== "tasks.get") return {};
    if (!params.timeline_anchor) return held;
    return new Promise((resolve) => releases.set(params.timeline_anchor, resolve));
  });
  await mount();
  host.querySelectorAll(".reply-quote")[0].click();
  await vi.waitFor(() => expect(releases.has("tc-old-one")).toBe(true));
  host.querySelectorAll(".reply-quote")[1].click();
  await vi.waitFor(() => expect(releases.has("tc-old-two")).toBe(true));
  const anchor = (id) => ({ ...answerFor({}, [comment({ id, body: `Earlier ${id}` })]),
    has_more: false, next_cursor: null, timeline_incarnation: "store-one" });
  releases.get("tc-old-two")(anchor("tc-old-two"));
  await vi.waitFor(() => expect(host.querySelector("#comment-tc-old-two")?.classList.contains("task-comment-target")).toBe(true));
  releases.get("tc-old-one")(anchor("tc-old-one"));
  await flush();
  expect(host.querySelector("#comment-tc-old-two")?.classList.contains("task-comment-target")).toBe(true);
  const anchors = (await trackerCache.readTaskRecord("dev-1", "proj-1", "task-1")).timeline_anchor_pages;
  expect(anchors["tc-old-two"].anchor).toBe("tc-old-two");
  expect(anchors["tc-old-one"]).toBeUndefined();
});

it("keeps independent mounted comment anchors when another tab selects a different target", async () => {
  carriesTimelinePaging = true;
  const held = { ...answerFor({}, TIMELINE.slice(2)), has_more: true, next_cursor: "before-new", timeline_incarnation: "store-one" };
  const anchor = (id) => ({ ...answerFor({}, [comment({ id, body: `Earlier ${id}` })]),
    has_more: false, next_cursor: null, timeline_incarnation: "store-one" });
  call = vi.fn(async (method, params) => method === "tasks.get" ? params.timeline_anchor ? anchor(params.timeline_anchor) : held : {});
  await mount({ commentId: "tc-old-one" }, { waitForPaint: false });
  await painted((root) => root.querySelector("#comment-tc-old-one.task-comment-target"), host);
  const otherFrame = document.createElement("iframe");
  document.body.append(otherFrame);
  const otherHost = otherFrame.contentDocument.createElement("div");
  otherFrame.contentDocument.body.append(otherHost);
  otherHost.scrollTo = vi.fn();
  const other = mountTaskPage(otherHost, { deviceId: "dev-1", projectId: "proj-1", projectKey: PROJECT_KEY,
    taskId: "task-1", commentId: "tc-old-two", callRpc: call, feed: () => feed, catalog: () => ({ providers: [] }), navigate: vi.fn() });
  try {
    await painted((root) => root.querySelector("#comment-tc-old-two.task-comment-target"), otherHost);
    expect(host.querySelector("#comment-tc-old-one")?.classList.contains("task-comment-target")).toBe(true);
    expect(otherHost.querySelector("#comment-tc-old-two")?.classList.contains("task-comment-target")).toBe(true);
  } finally {
    other.dispose(); otherFrame.remove();
  }
});

afterEach(() => {
  page?.dispose();
  vi.restoreAllMocks();
});

it("keeps plain task comments usable on a read-only legacy review", async () => {
  const { rememberReviewSupport } = await import("../src/core/taskReviewSupport.js");
  const { writeReviewRecord } = await import("../src/core/taskReviewCache.js");
  const review = { version: 1, state: "open", snapshots: [{ id: "old", number: 1, directories: [] }] };
  const answer = answerFor({ legacy_review: true }, [comment({ id: "anchored-legacy", body: "Saved context", anchor: { snapshot_id: "old", directory_id: "old-dir", path: "old.js", side: "new", line: 1 } })]);
  await rememberReviewSupport("dev-1", { reviews: { get: true, comments: true, snapshotRetired: true } });
  await writeReviewRecord({ deviceId: "dev-1", projectId: "proj-1", taskId: "task-1" }, review, 1);
  await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", answer);
  call = vi.fn(async (method) => method === "tasks.review.get" ? { review } : method === "tasks.get" ? answer : {});
  await mount({}, { waitForPaint: false });
  await painted(() => host.querySelector(".review-task-template") && host.querySelector("[data-task-comment-bar] #task-comment"), host);
  expect(host.querySelector('[data-review-pending]')).toBeNull();
  expect(host.querySelector('[data-review-verdict]')).toBeNull();
  expect(host.querySelector('[data-review-reply]')).toBeNull();
  const field = host.querySelector('#task-comment');
  field.value = "Keep this historical context";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  host.querySelector('[data-task-composer]').dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(listed('tasks.comment')).toHaveLength(1));
  expect(listed('tasks.comment')[0][1]).toMatchObject({ body: "Keep this historical context" });
  expect(listed('tasks.comment')[0][1].anchor).toBeUndefined();
  expect(listed('tasks.comment')[0][1].opinion).toBeUndefined();
});

it("refreshes review metadata and commits on reconnect while the old reads are held", async () => {
  const { readCached } = await import("../src/core/localCache.js");
  const { rememberReviewSupport } = await import("../src/core/taskReviewSupport.js");
  const { reviewAddress, writeReviewRecord } = await import("../src/core/taskReviewCache.js");
  const { reviewCommitsAddress } = await import("../src/core/taskReviewReads.js");
  const scope = { deviceId: "dev-1", projectId: "proj-1", taskId: "task-1" };
  const directory = { id: "dir", name: "repo", is_git: true };
  const snapshot = { id: "saved", number: 1, directories: [directory] };
  const review = { version: 1, state: "open", snapshots: [snapshot] };
  const answer = answerFor({ legacy_review: true });
  const replacement = { commits: [{ sha: "b".repeat(40), subject: "Replacement session" }] };
  await rememberReviewSupport(scope.deviceId, { reviews: { get: true, diff: true, commits: true } });
  await writeReviewRecord(scope, review, 1);
  await trackerCache.writeTaskRecord(scope.deviceId, scope.projectId, scope.taskId, answer);

  const old = {};
  currentSession = { name: "old" };
  call = vi.fn((method, params) => {
    if (method === "tasks.get") return Promise.resolve(answer);
    const commits = method === "tasks.review.diff" && params.mode === "commits";
    if (method !== "tasks.review.get" && !commits) return Promise.resolve({});
    const kind = commits ? "commits" : "review";
    if (currentSession.name === "old") return new Promise((resolve) => { old[kind] = resolve; });
    return Promise.resolve(commits ? replacement : { review: { ...review, version: 2 } });
  });

  try {
    await mount({}, { waitForPaint: false });
    const refreshReview = () => host.querySelector("[data-review-refresh]");
    const refresh = await vi.waitFor(() => {
      const button = refreshReview();
      expect(button).not.toBeNull();
      return button;
    }, { timeout: 3000 });
    refresh.click();
    await vi.waitFor(() => {
      expect(old.review).toBeTypeOf("function");
      expect(old.commits).toBeTypeOf("function");
    }, { timeout: 3000 });
    currentSession = { name: "replacement" };
    refreshReview().click();
    const expectReplacement = async () => {
      expect((await readCached(reviewAddress(scope)))?.value.review.version).toBe(2);
      const saved = await readCached(reviewCommitsAddress({ ...scope, directory, snapshot }));
      expect(saved?.value.commits).toEqual(replacement.commits);
    };
    await vi.waitFor(expectReplacement);
    old.review({ review });
    old.commits({ commits: [{ sha: "a".repeat(40), subject: "Old session" }] });
    await flush();
    await expectReplacement();
  } finally {
    old.review?.({ review });
    old.commits?.({ commits: [] });
  }
});

describe("comment header reply", () => {
  it.each([
    { anchor: { snapshot_id: "snap-1", directory_id: "dir-1", path: "a.js", side: "new", line: 1 } },
    { opinion: { snapshot_id: "snap-1", verdict: "approve" } },
    { reply_to: "tc-1" },
  ])("puts an eligible comment's icon last in its header: %j", async (metadata) => {
    const answer = answerFor({}, [
      comment({ id: "tc-icon", ...metadata }), comment({ id: "tc-plain" }),
    ]);
    call = vi.fn(async (method) => method === "tasks.get" ? answer : {});
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", answer);
    await mount({}, { waitForPaint: false });
    await vi.waitFor(() => expect(host.querySelector('[data-review-reply="tc-icon"]')).not.toBeNull());
    const button = host.querySelector('[data-review-reply="tc-icon"]');
    const head = host.querySelector("#comment-tc-icon .task-entry-head");
    expect(button.parentElement).toBe(head);
    expect(head.lastElementChild).toBe(button);
    expect(button.getAttribute("aria-label")).toBe("Reply");
    expect(button.title).toBe("Reply");
    expect(button.textContent.trim()).toBe("");
    expect(button.querySelector("svg")).not.toBeNull();
    expect(host.querySelectorAll("[data-review-reply]")).toHaveLength(1);
    expect(host.querySelector("#comment-tc-plain [data-review-reply]")).toBeNull();
    expect(host.querySelector('#comment-tc-plain [data-reply-to="tc-plain"]')).not.toBeNull();
  });

  it("retains review comment forms and replies through task cache refreshes", async () => {
    const scope = { deviceId: "dev-1", projectId: "proj-1", taskId: "task-1" };
    const { rememberReviewSupport } = await import("../src/core/taskReviewSupport.js");
    const { writeReviewRecord } = await import("../src/core/taskReviewCache.js");
    await rememberReviewSupport("dev-1", { reviews: { get: true, comments: true, pullRequests: true } });
    const review = { mode: "pull_request", version: 1, state: "open", snapshots: [{ id: "snap-1", number: 1, directories: [] }] };
    const answer = answerFor({}, [comment({ id: "tc-icon", opinion: { snapshot_id: "snap-1", verdict: "approve" } })]);
    await writeReviewRecord(scope, review, 1);
    call = vi.fn(async (method) => method === "tasks.review.get" ? { review } : answer);
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", answer);
    await mount({}, { waitForPaint: false });
    await painted(() => host.querySelector('.review-task-template #comment-tc-icon') && host.querySelector('[data-review-pending]'), host);
    expect(host.querySelector('[data-review-reply]')).not.toBeNull();
    expect(host.querySelector('[data-review-pending]')).not.toBeNull();
    expect(host.querySelector('[data-task-composer]')).not.toBeNull();
    expect(listed('tasks.comment')).toHaveLength(0);
  });
});

describe("review comment snapshot labels", () => {
  it("uses cached snapshot numbers and repaints when review history changes", async () => {
    const reviewCache = await import("../src/core/taskReviewCache.js");
    const written = comment({ id: "tc-review", body: "Check this line", anchor: {
      snapshot_id: "opaque-snapshot", directory_id: "dir-1", path: "a.js", side: "new", line: 4,
    } });
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", answerFor({}, [written]));
    call = vi.fn(async (method) => method === "tasks.get" ? answerFor({}, [written]) : {});
    await mount();
    const label = () => host.querySelector(".task-review-comment-meta")?.textContent || "";
    expect(label()).toContain("Earlier revision");
    expect(label()).not.toContain("opaque-snapshot");

    const scope = { deviceId: "dev-1", projectId: "proj-1", taskId: "task-1" };
    await reviewCache.writeReviewRecord(scope, { version: 1, state: "open", workspace_id: "ws-1",
      snapshots: [{ id: "opaque-snapshot", number: 2, directories: [] }] }, 1);
    await vi.waitFor(() => expect(label()).toContain("Revision 2"));
    await reviewCache.writeReviewRecord(scope, { version: 2, state: "open", workspace_id: "ws-2",
      snapshots: [{ id: "replacement", number: 3, directories: [] }] }, 2);
    await vi.waitFor(() => expect(label()).toContain("Earlier revision"));
    expect(label()).not.toContain("opaque-snapshot");
  });
});

describe("mounted task identity links", () => {
  it("links an unwatched prose author, then removes dead routes when the workspace cache changes", async () => {
    const agentId = "agent-01K5ZQ8M4T0J7WQ2R6X3YB9C4E";
    const workspaceId = "ws-3f2a91c4";
    const agent = { kind: "agent", agent_id: agentId };
    feed.items = [];
    feed.workspaces = [{ id: workspaceId, workspace_id: workspaceId,
      name: "spa-flaky-tests", projectKey: PROJECT_KEY, entity_id: "run-unwatched" }];
    const wire = structuredClone(tasksGetFixture.result.task);
    wire.id = "task-1";
    wire.body = `Ask @agent:${agentId} on this task.`;
    wire.assignee = agent;
    wire.links.workspace_ids = [workspaceId];
    call = vi.fn(async (method) => method === "tasks.get" ? {
      task: wire,
      timeline: [{ type: "comment", id: "tc-unwatched", author: agent,
        body: "I can take this.", created_at: "2026-09-19T10:12:00Z" }],
    } : {});
    // What a reference in the body names comes off the index the app fills
    // from this same feed (core/referenceIndexFeed.js, #229).
    const index = await import("../src/core/referenceIndex.js");
    index.holdReferenceSources({ feed, tasks: {} });
    await mount({}, { waitForPaint: false });
    await vi.waitFor(() => expect(host.querySelector(".task-comment .task-entry-head a[href*='agent=']")).not.toBeNull());
    expect(host.querySelector(".task-page-body a[href*='agent=']")).not.toBeNull();
    const info = openTaskInfo(host);
    expect(info.querySelector(".task-assignee-current a[href*='agent=']")).not.toBeNull();
    expect(host.querySelector(".task-page-links a[href*='workspace']")).not.toBeNull();

    feed.workspaces = [];
    index.holdReferenceSources({ feed: { ...feed }, tasks: {} });
    page.feedMoved();
    expect(host.querySelector(".task-comment .task-entry-head a[href*='agent=']")).toBeNull();
    expect(host.querySelector(".task-page-body a[href*='agent=']")).toBeNull();
    expect(info.querySelector(".task-assignee-current a[href*='agent=']")).toBeNull();
    expect(host.querySelector(".task-page-links a[href*='workspace']")).toBeNull();
    expect(host.querySelector(".task-comment .task-entry-head").textContent).toContain("spa-flaky-tests · Fix drag");
  });
});

describe("task unread navigation", () => {
  it("does not mark a task read in a hidden tab, and marks it when the tab is shown", async () => {
    carriesWatching = true;
    const timeline = [
      event({ id: "te-01M37FGQD48628P29BG1A4BB01", actor: { kind: "user" } }),
      comment({ id: "tc-01M37FGQD48628P29BG1A4BB02", author: { kind: "agent", agent_id: "agent-1" } }),
    ];
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", {
      task: task({ id: "task-1", project_id: "proj-1", read_through: timeline[0].id }),
      timeline,
    });
    call = vi.fn((method) => method === "tasks.get" ? new Promise(() => {}) : Promise.resolve({}));
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    try {
      await mount({}, { waitForPaint: false });
      await vi.waitFor(() => expect(host.querySelector(".task-unread-line")).not.toBeNull());
      expect(listed("tasks.read_through")).toEqual([]);
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.waitFor(() => expect(listed("tasks.read_through")).toHaveLength(1));
      expect(listed("tasks.read_through")[0][1].event_id).toBe(timeline[1].id);
    } finally {
      hidden.mockRestore();
    }
  });

  it("does not mark a task read in a visible unfocused window, and marks it on focus", async () => {
    carriesWatching = true;
    const timeline = [
      event({ id: "te-01M37FGQD48628P29BG1A4BB01", actor: { kind: "user" } }),
      comment({ id: "tc-01M37FGQD48628P29BG1A4BB02", author: { kind: "agent", agent_id: "agent-1" } }),
    ];
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", {
      task: task({ id: "task-1", project_id: "proj-1", read_through: timeline[0].id }),
      timeline,
    });
    call = vi.fn((method) => method === "tasks.get" ? new Promise(() => {}) : Promise.resolve({}));
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    try {
      await mount({}, { waitForPaint: false });
      await vi.waitFor(() => expect(host.querySelector(".task-unread-line")).not.toBeNull());
      expect(listed("tasks.read_through")).toEqual([]);
      focused.mockReturnValue(true);
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() => expect(listed("tasks.read_through")).toHaveLength(1));
      expect(listed("tasks.read_through")[0][1].event_id).toBe(timeline[1].id);
    } finally {
      focused.mockRestore();
    }
  });

  it("paints the cached boundary without a task read capability", async () => {
    await mount({}, { waitForPaint: false });
    await vi.waitFor(() => expect(host.querySelector(".task-unread-line")).not.toBeNull());
    expect(listed("tasks.read_through")).toEqual([]);
  });

  it("keeps the cached boundary before a status event after reporting the visible rows", async () => {
    carriesWatching = true;
    const timeline = [
      event({ id: "te-01M37FGQD48628P29BG1A4BB01", actor: { kind: "user" } }),
      comment({ id: "tc-01M37FGQD48628P29BG1A4BB02", author: { kind: "user" } }),
      event({ id: "te-01M37FGQD48628P29BG1A4BB03", kind: "moved", payload: { from: "ready", to: "in_progress" },
        actor: { kind: "agent", agent_id: "agent-1" } }),
      comment({ id: "tc-01M37FGQD48628P29BG1A4BB04", author: { kind: "agent", agent_id: "agent-1" } }),
    ];
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", {
      task: task({ id: "task-1", project_id: "proj-1", read_through: timeline[0].id }),
      timeline,
    });
    // Keep the live read pending so this assertion can only pass from the
    // actual cached task-page wiring, before this visit's mark returns.
    call = vi.fn((method) => method === "tasks.get" ? new Promise(() => {}) : Promise.resolve({}));
    await mount({}, { waitForPaint: false });
    await vi.waitFor(() => expect(host.querySelector(".task-unread-line")).not.toBeNull());
    const line = host.querySelector(".task-unread-line");
    expect(line.nextElementSibling.classList.contains("task-event")).toBe(true);
    expect(line.previousElementSibling.id).toBe(`comment-${timeline[1].id}`);
    await vi.waitFor(() => expect(listed("tasks.read_through")).toHaveLength(1));
    expect(listed("tasks.read_through")[0][1].event_id).toBe(timeline[3].id);

    expect(host.querySelector(".task-unread-line")).toBe(line);
  });

  it("uses an accepted cached read floor on revisit, even after a stale detail repaint", async () => {
    carriesWatching = true;
    const timeline = [
      event({ id: "te-01M37FGQD48628P29BG1A4BB01", actor: { kind: "user" } }),
      comment({ id: "tc-01M37FGQD48628P29BG1A4BB02", author: { kind: "agent", agent_id: "agent-1" } }),
      comment({ id: "tc-01M37FGQD48628P29BG1A4BB03", author: { kind: "agent", agent_id: "agent-1" } }),
    ];
    const stale = answerFor({ read_through: timeline[0].id }, timeline);
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", stale);
    // Leave tasks.get outstanding across both visits: only the cache can
    // paint, and the accepted mark must outlive the first page instance.
    // tasks.read_through returns a full task (fixtures/api/v1/tasks.read_through.json),
    // with identity matching the action's captured project/task/number.
    call = vi.fn((method) => method === "tasks.get" ? new Promise(() => {}) : Promise.resolve(answerFor({
      project_id: "proj-1", watched: true, read_through: timeline[2].id,
    }, timeline)));
    await mount({}, { waitForPaint: false });
    await vi.waitFor(() => expect(host.querySelector(".task-unread-line")).not.toBeNull());
    await vi.waitFor(async () => expect((await trackerCache.readTaskRecord("dev-1", "proj-1", "task-1"))?.task.read_through)
      .toBe(timeline[2].id));

    page.dispose();
    const seen = [];
    await mount({ onTaskRead: (one) => seen.push(one.read_through) }, { waitForPaint: false });
    await vi.waitFor(() => expect(host.querySelector(".task-page-title")).not.toBeNull());
    expect(host.querySelector(".task-unread-line")).toBeNull();
    expect(host.querySelector(".new-messages-dock").hidden).toBe(true);

    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", stale);
    expect((await trackerCache.readTaskRecord("dev-1", "proj-1", "task-1")).task.read_through).toBe(timeline[2].id);
    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(1));
    expect(host.querySelector(".task-unread-line")).toBeNull();
  });

  it("keeps read floors monotonic and scoped to one device, project and task", async () => {
    const first = "te-01M37FGQD48628P29BG1A4BB01";
    const later = "tc-01M37FGQD48628P29BG1A4BB03";
    for (const [device, project, id] of [
      ["dev-1", "proj-1", "task-1"], ["dev-2", "proj-1", "task-1"],
      ["dev-1", "proj-2", "task-1"], ["dev-1", "proj-1", "task-2"],
    ]) await trackerCache.writeTaskRecord(device, project, id, answerFor({ id, project_id: project, read_through: first }));
    await trackerCache.advanceTaskReadThrough("dev-1", "proj-1", "task-1", later);
    await trackerCache.advanceTaskReadThrough("dev-1", "proj-1", "task-1", first);
    await trackerCache.advanceTaskReadThrough("dev-1", "proj-1", "task-1", "comment-3");
    expect((await trackerCache.readTaskRecord("dev-1", "proj-1", "task-1")).task.read_through).toBe(later);
    for (const [device, project, id] of [
      ["dev-2", "proj-1", "task-1"], ["dev-1", "proj-2", "task-1"], ["dev-1", "proj-1", "task-2"],
    ]) expect((await trackerCache.readTaskRecord(device, project, id)).task.read_through).toBe(first);
  });
});

describe("the task", () => {
  it("refuses a full response from another project without publishing or painting it", async () => {
    call = vi.fn(async () => answerFor({ project_id: "p1", title: "Foreign task" }));
    await mount();
    expect(listed("tasks.get")[0][1]).toEqual({ task_id: "task-1" });
    expect(host.querySelector(".task-page-title")).toBeNull();
    expect(await trackerCache.readTaskRecord("dev-1", "proj-1", "task-1")).toBeNull();
  });

  it("publishes and paints a full response matching the mounted project", async () => {
    call = vi.fn(async () => answerFor({ project_id: "proj-1", title: "Matching task" }));
    await mount();
    expect(host.querySelector(".task-page-title").textContent).toBe("Matching task");
    const held = await trackerCache.readTaskRecord("dev-1", "proj-1", "task-1");
    expect(held.task.id).toBe("task-1");
    expect(held.task.project_id).toBe("proj-1");
    expect(held.task.title).toBe("Matching task");
  });

  it("reads it by id and draws its title and number", async () => {
    await mount();
    expect(listed("tasks.get")[0][1]).toEqual({ task_id: "task-1" });
    expect(host.querySelector(".task-page-title").textContent).toBe("Kanban drag does not persist");
    expect(host.querySelector(".task-number").textContent).toBe("#12");
  });

  it("renders the body as markdown", async () => {
    call = vi.fn(async () => answerFor({ body: "Dragging a card **does not** persist." }));
    await mount();
    expect(host.querySelector(".task-page-body strong").textContent).toBe("does not");
  });

  it("says so rather than leaving a gap when there is no description", async () => {
    call = vi.fn(async () => answerFor({ body: "" }));
    await mount();
    expect(host.querySelector(".task-page-body").textContent).toBe("No description.");
  });

  it("shows legacy Closed as the status", async () => {
    call = vi.fn(async () => answerFor({ state: "closed", status: "in_progress" }));
    await mount();
    expect(host.querySelector(".task-page-state").textContent).toBe("Closed");
    expect(host.querySelector("[data-task-status-chip]").getAttribute("aria-label")).toBe("Status: Closed");
  });

  it("paints from the cache before the bridge answers", async () => {
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", {
      task: task({ id: "task-1", project_id: "proj-1", number: 12, title: "From the cache" }),
      timeline: [],
    });
    let settle;
    call = vi.fn((method) => (method === "tasks.get" ? new Promise((resolve) => { settle = resolve; }) : Promise.resolve({})));
    await mount();
    expect(host.querySelector(".task-page-title").textContent).toBe("From the cache");
    settle(answerFor());
    await flush();
    expect(host.querySelector(".task-page-title").textContent).toBe("Kanban drag does not persist");
  });

  it("writes what it read back through the cache, so the revisit is warm", async () => {
    await mount();
    const held = await trackerCache.readTaskRecord("dev-1", "proj-1", "task-1");
    expect(held.task.number).toBe(12);
    expect(held.timeline).toHaveLength(4);
  });

  it("restores an unsent comment and clears it only after a successful send", async () => {
    const { readUiRecord } = await import("../src/core/localUiStore.js");
    const { uiAddress } = await import("../src/core/localUiState.js");
    const address = uiAddress({ deviceId: "dev-1", entityId: "task-1", view: "tracker-task", kind: "draft", sub: "proj-1" });
    await mount({}, { waitForPaint: false });
    await vi.waitFor(() => expect(host.querySelector("#task-comment")).not.toBeNull());
    const field = host.querySelector("#task-comment");
    field.value = "Keep this thought";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(async () => expect((await readUiRecord(address))?.value.body).toBe("Keep this thought"));
    page.dispose();
    await mount({ taskId: "task-2" }, { waitForPaint: false });
    await vi.waitFor(() => expect(host.querySelector("#task-comment")).not.toBeNull());
    expect(host.querySelector("#task-comment").value).toBe("");
    page.dispose();
    await mount({}, { waitForPaint: false });
    await vi.waitFor(() => expect(host.querySelector("#task-comment")?.value).toBe("Keep this thought"));
    host.querySelector("[data-task-composer]").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
    await vi.waitFor(async () => expect((await readUiRecord(address))?.value.body).toBe(""));
  });

  it("repaints from a task-cache write while tasks.get stays absent", async () => {
    call = vi.fn(() => new Promise(() => {}));
    await mount();
    expect(host.querySelector(".task-page-title")).toBeNull();

    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", {
      task: task({ id: "task-1", project_id: "proj-1", number: 12, title: "Announced detail" }),
      timeline: [],
    });
    await flush();

    expect(host.querySelector(".task-page-title").textContent).toBe("Announced detail");
  });
});

describe("the timeline", () => {
  it("paints Dismiss from cached pending asks and removes it as soon as the dismissal is acknowledged", async () => {
    carriesWatching = true;
    const ask = comment({ id: "tc-01M37FGQD48628P29BG1A4BB02", author: { kind: "agent" },
      mentions_user: true, ask_pending: true });
    const other = comment({ id: "tc-01M37FGQD48628P29BG1A4BB03", author: { kind: "agent" },
      mentions_user: true, ask_pending: true });
    const initial = answerFor({ watched: true, has_pending_asks: true }, [ask, other]);
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", initial);
    let acknowledge;
    call = vi.fn((method) => {
      if (method === "tasks.get") return new Promise(() => {});
      if (method === "tasks.dismiss_ask") return new Promise((resolve) => { acknowledge = resolve; });
      return Promise.resolve({});
    });
    await mount({}, { waitForPaint: false });
    const dismiss = (id) => host.querySelector(`#comment-${id} [data-task-ask-dismiss]`);
    await vi.waitFor(() => expect(listed("tasks.read_through")).toHaveLength(1));
    expect(dismiss(ask.id)?.textContent.trim()).toBe("Dismiss");
    expect(dismiss(other.id)).not.toBeNull();
    dismiss(ask.id).click();
    await vi.waitFor(() => expect(listed("tasks.dismiss_ask")).toHaveLength(1));
    expect(listed("tasks.dismiss_ask")[0][1]).toEqual({ task_id: "task-1", comment_id: ask.id });
    expect(dismiss(ask.id).disabled).toBe(true);
    acknowledge({ task: initial.task, comment_id: ask.id });
    await vi.waitFor(() => expect(dismiss(ask.id)).toBeNull());
    expect(dismiss(other.id)).not.toBeNull();
    expect(host.querySelector(`#comment-${ask.id}`).classList.contains("task-comment-mentioned")).toBe(true);
  });

  it("offers no Dismiss where the device keeps alerts, and says how the comment's own alert ended", async () => {
    const { alertOf, cacheAlertSupport } = await import("./alertsFixture.js");
    const { writeAlerts } = await import("../src/core/alertCache.js");
    await cacheAlertSupport("dev-1");
    try {
      const alert = alertOf({ id: "al-page", source: { kind: "task", task_id: "task-1", comment_id: "tc-ask" },
        options: [{ id: "one", label: "Blue" }] });
      const ask = comment({ id: "tc-ask", author: { kind: "agent" }, mentions_user: true, ask_pending: true, alert });
      await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", answerFor({ has_pending_asks: true }, [ask]));
      call = vi.fn((method) => method === "tasks.get" ? new Promise(() => {}) : Promise.resolve({}));
      await mount({}, { waitForPaint: false });
      const row = () => host.querySelector("#comment-tc-ask");
      await vi.waitFor(() => expect(row()).not.toBeNull());
      expect(row().querySelector("[data-task-ask-dismiss], .alert-outcome")).toBeNull();
      expect(row().querySelector(".task-comment-body").dataset.drawsAlert).toBe("al-page");
      expect(row().classList.contains("task-comment-mentioned")).toBe(false);

      await writeAlerts("dev-1", [{ ...alert, state: "answered", revision: alert.revision + 1,
        resolution: { by: { kind: "user" }, at: ask.created_at, option_ids: ["one"] } }]);
      await vi.waitFor(() => expect(row().querySelector(".alert-outcome")?.textContent).toBe("Answered · Blue"));
      const answer = host.querySelector('[data-alert-answer="al-page"]');
      expect(answer.previousElementSibling).toBe(row());
      expect(answer.hasAttribute("data-comment-id")).toBe(false);
      answer.querySelector("[data-quote-jump]").click();
      await vi.waitFor(() => expect(row().classList.contains("task-comment-target")).toBe(true));
    } finally {
      await cacheAlertSupport("dev-1", false);
    }
  });

  it("keeps a failed dismissal actionable without clearing the cached ask", async () => {
    const ask = comment({ id: "tc-ask", author: { kind: "agent" }, mentions_user: true, ask_pending: true });
    const initial = answerFor({ has_pending_asks: true }, [ask]);
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", initial);
    call = vi.fn((method) => method === "tasks.get" ? new Promise(() => {})
      : Promise.reject(new Error("Try again")));
    await mount({}, { waitForPaint: false });
    const dismiss = () => host.querySelector("[data-task-ask-dismiss]");
    await vi.waitFor(() => expect(dismiss()).not.toBeNull());
    dismiss().click();
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalledWith("Could not dismiss this ask", "Try again"));
    expect(dismiss()?.disabled).toBe(false);
    expect((await trackerCache.readTaskRecord("dev-1", "proj-1", "task-1")).timeline[0].ask_pending).toBe(true);
  });

  it("renders a mentioned comment from the bridge's tasks.get fixture", async () => {
    call = vi.fn(async () => tasksGetFixture.result);
    await mount({ taskId: tasksGetFixture.params.task_id }, { waitForPaint: false });

    const mentioned = tasksGetFixture.result.timeline.find((entry) => entry.type === "comment" && entry.mentions_user);
    await vi.waitFor(() => expect(host.querySelector(`#comment-${mentioned.id}`)).not.toBeNull());
    const row = host.querySelector(`#comment-${mentioned.id}`);
    expect(row?.classList.contains("task-comment-mentioned")).toBe(true);
    expect(row.querySelector(".task-comment-body").textContent).toBe(mentioned.body);
  });

  it("keeps a mentioned comment marked through cached, live, and read-state paints", async () => {
    const mentioned = comment({ id: "tc-mention", author: { kind: "agent", agent_id: "agent-1" }, mentions_user: true });
    const plain = comment({ id: "tc-plain", author: { kind: "agent", agent_id: "agent-1" } });
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", answerFor({}, [mentioned, plain]));
    let settle;
    call = vi.fn((method) => method === "tasks.get"
      ? new Promise((resolve) => { settle = resolve; })
      : Promise.resolve({}));
    await mount({}, { waitForPaint: false });

    const marked = () => host.querySelector("#comment-tc-mention");
    const unmarked = () => host.querySelector("#comment-tc-plain");
    await vi.waitFor(() => {
      expect(marked()).not.toBeNull();
      expect(unmarked()).not.toBeNull();
      expect(listed("tasks.get")).toHaveLength(1);
    });
    expect(settle).toBeTypeOf("function");
    expect(marked().classList.contains("task-comment-mentioned")).toBe(true);
    expect(unmarked().classList.contains("task-comment-mentioned")).toBe(false);

    settle(answerFor({ read_through: "tc-mention" }, [{ ...mentioned, body: "New live wording" }, plain]));
    await vi.waitFor(() => expect(marked().querySelector(".task-comment-body").textContent).toBe("New live wording"));
    expect(marked().classList.contains("task-comment-mentioned")).toBe(true);

    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", answerFor({}, [
      { ...mentioned, mentions_user: false }, { ...plain, mentions_user: true },
    ]));
    await vi.waitFor(() => expect(unmarked().classList.contains("task-comment-mentioned")).toBe(true));
    expect(marked().classList.contains("task-comment-mentioned")).toBe(false);
  });

  it("scrolls to and highlights a routed comment after the cache paints", async () => {
    host.scrollTo = vi.fn();
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", answerFor());
    call = vi.fn(() => new Promise(() => {}));
    await mount({ commentId: "tc-2" }, { waitForPaint: false });
    await vi.waitFor(() => expect(host.querySelector("#comment-tc-2")?.classList.contains("task-comment-target")).toBe(true));
    expect(host.scrollTo).toHaveBeenCalledWith({ top: -20, behavior: "auto" });
  });

  it("opens a missing comment at the top without an error", async () => {
    await mount({ commentId: "tc-missing" }, { waitForPaint: false });
    await vi.waitFor(() => expect(host.querySelector(".task-page-title")?.textContent).toBe("Kanban drag does not persist"));
    expect(host.querySelector(".task-comment-target")).toBeNull();
    expect(host.scrollTop).toBe(0);
    expect(notifyError).not.toHaveBeenCalled();
  });

  // Comments and events interleave into one ascending list, in the order the
  // bridge answered them.
  it("interleaves comments and events in the order they arrived", async () => {
    await mount();
    expect(entries()).toEqual([
      "You filed this",
      "You This reproduces on a phone too.",
      "wire-facade · Agent 1 moved this from Backlog to In progress",
      "wire-facade · Agent 1 On it.",
    ]);
  });

  it("names an agent by its workspace and its place on that workspace's strip", async () => {
    await mount();
    expect(host.querySelectorAll(".task-comment strong")[1].textContent).toBe("wire-facade · Agent 1");
  });

  it("says nothing has happened yet when the timeline is empty", async () => {
    call = vi.fn(async () => answerFor({}, []));
    await mount();
    expect(host.querySelector(".task-empty").textContent).toContain("Nothing has happened");
  });
});

describe("the composer", () => {
  const pressEnter = (field, modifiers = {}) => {
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...modifiers });
    field.dispatchEvent(event);
    return event;
  };

  const typeComment = (field, body) => {
    field.value = body;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  };

  it("keeps a newer persisted comment draft when a cached failed write is restored on mount", async () => {
    const { writeUiRecord } = await import("../src/core/localUiStore.js");
    const { uiAddress } = await import("../src/core/localUiState.js");
    await writeUiRecord(uiAddress({ deviceId: "dev-1", entityId: "task-1", view: "tracker-task", kind: "draft", sub: "proj-1" }), { body: "a newer unsent draft" });
    const row = { operationId: "old-comment", state: "failed", effect: "unapplied", draft: { body: "the older refused comment" }, owner: { kind: "task-comment", taskId: "task-1", projectId: "proj-1" } };
    const service = { readOperations: () => [row], subscribe: () => () => {} };
    await mount({ writeOperations: service });
    expect(host.querySelector("#task-comment").value).toBe("a newer unsent draft");
    expect(host.querySelector("[data-comment-recovery]").textContent).toContain("the older refused comment");
  });

  it("persists comment recovery metadata before support is known and releases its sending state at ack", async () => {
    const listeners = new Set();
    let rows = [];
    const service = { supports: () => false, readOperations: () => rows, subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); }, dismiss: vi.fn(async () => {}), checkAgain: vi.fn(async () => {}) };
    let holdRead = false;
    call = vi.fn(async (method) => {
      if (method === "tasks.comment") return { phase: "ack", operation_id: "accepted-comment" };
      if (method === "tasks.get") return holdRead ? new Promise(() => {}) : answerFor();
      return {};
    });
    await mount({ writeOperations: service });
    const field = host.querySelector("#task-comment");
    typeComment(field, "a comment to preserve");
    holdRead = true;
    host.querySelector("[data-task-composer]").dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    expect(listed("tasks.comment")[0][2]).toMatchObject({ owner: { kind: "task-comment", taskId: "task-1", projectId: "proj-1" }, draft: { body: "a comment to preserve" } });
    expect(field.disabled).toBe(false);
    expect(field.value).toBe("");
    rows = [{ operationId: "accepted-comment", state: "failed", effect: "unapplied", draft: { body: "a comment to preserve" }, owner: { kind: "task-comment", taskId: "task-1", projectId: "proj-1" } }];
    listeners.forEach((fn) => fn());
    await flush();
    expect(field.value).toBe("a comment to preserve");
    expect(host.querySelector("[data-comment-recovery]").textContent).toContain("Your comment wasn’t saved");
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("keeps the draft usable when its pre-send ownership record cannot be persisted", async () => {
    await mount();
    const field = host.querySelector("#task-comment");
    typeComment(field, "preserve on storage failure");
    await new Promise((resolve) => setTimeout(resolve, 220));
    const uiStore = await import("../src/core/localUiStore.js");
    const refusal = vi.spyOn(uiStore, "writeUiRecordIfUnwritten").mockRejectedValueOnce(new Error("draft storage refused"));
    host.querySelector("[data-task-composer]").dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    refusal.mockRestore();
    expect(listed("tasks.comment")).toHaveLength(0);
    expect(field.value).toBe("preserve on storage failure");
    expect(field.disabled).toBe(false);
    expect(notifyError).toHaveBeenCalledWith("Could not add this comment", "draft storage refused");
  });

  it("reports a legacy uncertain comment failure and keeps its draft", async () => {
    call = vi.fn(async (method) => {
      if (method === "tasks.comment") throw Object.assign(new Error("legacy timeout"), { uncertain: true });
      return method === "tasks.get" ? answerFor() : {};
    });
    await mount();
    const field = host.querySelector("#task-comment");
    typeComment(field, "keep this legacy draft");
    host.querySelector("[data-task-composer]").dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    expect(notifyError).toHaveBeenCalledWith("Could not add this comment", "legacy timeout");
    expect(field.value).toBe("keep this legacy draft");
  });

  it("shows only the cached action error when a durable comment is refused before ack", async () => {
    const listeners = new Set();
    let rows = [];
    const service = { readOperations: () => rows, subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); } };
    call = vi.fn(async (method, _params, options) => {
      if (method === "tasks.comment") {
        rows = [{ operationId: options.operationId, owner: options.owner, draft: options.draft, state: "failed", effect: "unapplied", error: { message: "not admitted" } }];
        listeners.forEach((fn) => fn());
        throw new Error("not admitted");
      }
      return method === "tasks.get" ? answerFor() : {};
    });
    await mount({ writeOperations: service });
    typeComment(host.querySelector("#task-comment"), "a refused durable comment");
    host.querySelector("[data-task-composer]").dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    expect(host.querySelectorAll(".chat-recovery-entry")).toHaveLength(1);
    expect(notifyError).not.toHaveBeenCalled();
    const { readUiRecord } = await import("../src/core/localUiStore.js");
    const { uiAddress } = await import("../src/core/localUiState.js");
    const saved = await readUiRecord(uiAddress({ deviceId: "dev-1", entityId: "task-1", view: "tracker-task", kind: "draft", sub: "proj-1" }));
    expect(saved.value).toMatchObject({ body: "a refused durable comment" });
    expect(host.querySelector('[data-task-composer] button[type="submit"]').disabled).toBe(false);
  });

  it.each([true, false])("preserves or restores an expired failed-unapplied comment and retries with a new ID (owned draft: %s)", async (ownedDraft) => {
    const { writeUiRecord } = await import("../src/core/localUiStore.js");
    const { uiAddress } = await import("../src/core/localUiState.js");
    const row = {
      operationId: "expired-comment", state: "result_expired", outcome: "failed", effect: "unapplied",
      unresolved: false, overlayActive: false, acknowledged: true,
      owner: { kind: "task-comment", taskId: "task-1", projectId: "proj-1" },
      draft: { body: "keep this expired comment", attachments: [] },
    };
    if (ownedDraft) {
      await writeUiRecord(uiAddress({ deviceId: "dev-1", entityId: "task-1", view: "tracker-task", kind: "draft", sub: "proj-1" }), {
        body: row.draft.body, submittedOperationId: row.operationId,
      });
    }
    const service = { readOperations: () => [row], subscribe: () => () => {}, dismiss: vi.fn(async () => {}) };
    call = vi.fn(async (method, _params, options) => {
      if (method === "tasks.comment") return { phase: "ack", operation_id: options.operationId };
      return method === "tasks.get" ? answerFor() : {};
    });
    await mount({ writeOperations: service });
    expect(host.querySelector("#task-comment").value).toBe(row.draft.body);
    expect(host.querySelector('[data-task-composer] button[type="submit"]').disabled).toBe(false);
    expect(host.querySelector('[data-write-action="retry"]').textContent).toBe("Retry");
    host.querySelector('[data-write-action="retry"]').click();
    await flush();
    expect(listed("tasks.comment")).toHaveLength(1);
    expect(listed("tasks.comment")[0][1].body).toBe(row.draft.body);
    expect(listed("tasks.comment")[0][2].operationId).not.toBe(row.operationId);
    expect(service.dismiss).toHaveBeenCalledWith(row.operationId);
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("blocks a restored submitted draft while its durable ownership lookup is still loading", async () => {
    const { writeUiRecord } = await import("../src/core/localUiStore.js");
    const { uiAddress } = await import("../src/core/localUiState.js");
    await writeUiRecord(uiAddress({ deviceId: "dev-1", entityId: "task-1", view: "tracker-task", kind: "draft", sub: "proj-1" }), { body: "pending cache lookup", submittedOperationId: "pending-comment" });
    let resolveLookup;
    const service = { readOperations: () => [], subscribe: () => () => {}, get: () => new Promise((resolve) => { resolveLookup = resolve; }) };
    await mount({ writeOperations: service });
    expect(host.querySelector('[data-task-composer] button[type="submit"]').disabled).toBe(true);
    host.querySelector("[data-task-composer]").dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    expect(listed("tasks.comment")).toHaveLength(0);
    resolveLookup({ operationId: "pending-comment", state: "queued", owner: { kind: "task-comment", taskId: "task-1", projectId: "proj-1" }, draft: { body: "pending cache lookup" } });
    await flush();
    expect(host.querySelector("#task-comment").value).toBe("");
  });

  it("consumes a submitted draft restored before ack and prevents a second write", async () => {
    const { writeUiRecord } = await import("../src/core/localUiStore.js");
    const { uiAddress } = await import("../src/core/localUiState.js");
    await writeUiRecord(uiAddress({ deviceId: "dev-1", entityId: "task-1", view: "tracker-task", kind: "draft", sub: "proj-1" }), { body: "already submitted", submittedOperationId: "pending-comment" });
    const row = { operationId: "pending-comment", state: "queued", acknowledged: false, owner: { kind: "task-comment", taskId: "task-1", projectId: "proj-1" }, draft: { body: "already submitted" } };
    const service = { readOperations: () => [row], subscribe: () => () => {} };
    await mount({ writeOperations: service });
    host.querySelector("[data-task-composer]").dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    expect(listed("tasks.comment")).toHaveLength(0);
    expect(host.querySelector("#task-comment").value).toBe("");
    typeComment(host.querySelector("#task-comment"), "already submitted");
    host.querySelector("[data-task-composer]").dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    expect(listed("tasks.comment")).toHaveLength(1);
    expect(listed("tasks.comment")[0][2].operationId).not.toBe("pending-comment");
    expect(row.draft.body).toBe("already submitted");
  });

  it("sends a comment and re-reads the task", async () => {
    await mount();
    const field = host.querySelector("#task-comment");
    field.value = "  Looking at the drag handler.  ";
    field.dispatchEvent(new Event("input"));
    call.mockClear();
    host.querySelector("[data-task-composer]").dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    expect(listed("tasks.comment")[0][1]).toEqual({ task_id: "task-1", body: "Looking at the drag handler." });
    expect(listed("tasks.get")).toHaveLength(1);
  });

  it("sends Ctrl+Enter from the mounted comment box through tasks.comment", async () => {
    await mount({}, { waitForPaint: false });
    await vi.waitFor(() => expect(host.querySelector("#task-comment")).not.toBeNull());
    const field = host.querySelector("#task-comment");
    typeComment(field, "From the keyboard");
    call.mockClear();

    expect(pressEnter(field, { ctrlKey: true }).defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
    expect(listed("tasks.comment")[0][1]).toEqual({ task_id: "task-1", body: "From the keyboard" });
  });

  it("sends Cmd+Enter while leaving plain Enter available for a newline", async () => {
    await mount({}, { waitForPaint: false });
    await vi.waitFor(() => expect(host.querySelector("#task-comment")).not.toBeNull());
    const field = host.querySelector("#task-comment");
    typeComment(field, "Mac comment");
    call.mockClear();

    expect(pressEnter(field).defaultPrevented).toBe(false);
    expect(field.value).toBe("Mac comment");
    expect(listed("tasks.comment")).toHaveLength(0);
    expect(pressEnter(field, { metaKey: true }).defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
    expect(listed("tasks.comment")[0][1].body).toBe("Mac comment");
  });

  it("does not send an empty comment on Ctrl+Enter", async () => {
    await mount({}, { waitForPaint: false });
    await vi.waitFor(() => expect(host.querySelector("#task-comment")).not.toBeNull());
    const field = host.querySelector("#task-comment");
    typeComment(field, "   ");
    call.mockClear();

    expect(pressEnter(field, { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(listed("tasks.comment")).toHaveLength(0);
  });

  it("ignores Ctrl+Enter during IME composition", async () => {
    await mount({}, { waitForPaint: false });
    await vi.waitFor(() => expect(host.querySelector("#task-comment")).not.toBeNull());
    const field = host.querySelector("#task-comment");
    typeComment(field, "Still composing");
    call.mockClear();

    expect(pressEnter(field, { ctrlKey: true, isComposing: true }).defaultPrevented).toBe(false);
    expect(listed("tasks.comment")).toHaveLength(0);
  });

  it("does not post twice when Ctrl+Enter is pressed again while sending", async () => {
    await mount({}, { waitForPaint: false });
    await vi.waitFor(() => expect(host.querySelector("#task-comment")).not.toBeNull());
    const field = host.querySelector("#task-comment");
    typeComment(field, "Only once");
    let finishSend;
    call.mockImplementation((method) => method === "tasks.comment"
      ? new Promise((resolve) => { finishSend = resolve; })
      : Promise.resolve(method === "tasks.get" ? answerFor() : {}));
    call.mockClear();

    pressEnter(field, { ctrlKey: true });
    pressEnter(field, { ctrlKey: true });
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
    const sendingField = host.querySelector("#task-comment");
    // The box is empty and ready for the next one (#417), so a third press has nothing to send.
    expect(sendingField.readOnly).toBe(false);
    expect(sendingField.value).toBe("");
    pressEnter(sendingField, { ctrlKey: true });
    expect(listed("tasks.comment")).toHaveLength(1);
    finishSend({});
    await flush();
    expect(listed("tasks.comment")).toHaveLength(1);
  });

  it("will not send an empty one", async () => {
    await mount();
    expect(host.querySelector('.task-composer button[type="submit"]').disabled).toBe(true);
  });

  // #57: the comment box takes files too, and only against a bridge that can
  // carry them. A press that cannot work is worse than no press.
  it("offers the paperclip before the bridge has announced file support", async () => {
    await mount();
    expect(host.querySelector(".task-composer .composer-attach")).not.toBeNull();
    expect(host.querySelector(".task-composer .composer.attachable")).not.toBeNull();

    page?.dispose?.();
    carriesAttachments = false;
    document.body.innerHTML = '<div id="page"></div>';
    host = document.querySelector("#page");
    await mount();
    expect(host.querySelector(".task-composer .composer-attach")).not.toBeNull();
    expect(host.querySelector(".task-composer .composer-tray")).not.toBeNull();
    expect(host.querySelector(".task-composer .composer-dropmask")).not.toBeNull();
    expect(host.querySelector("#task-comment")).not.toBeNull();
  });

  it("reverts a refused watch and explains an unsupported command plainly", async () => {
    await mount();
    const refusal = Promise.withResolvers();
    const respond = call.getMockImplementation();
    call.mockImplementation((method, ...args) => method === "tasks.watch" ? refusal.promise : respond(method, ...args));
    host.querySelector(".rail-watch").click();
    await painted((root) => root.querySelector('.rail-watch[aria-pressed="true"]'), host);
    await called(call, () => listed("tasks.watch").length > 0);
    refusal.reject(new Error("unknown method: tasks.watch"));
    await called(notifyError);
    await painted((root) => root.querySelector('.rail-watch[aria-pressed="false"]'), host);
    expect(host.querySelector(".rail-watch").getAttribute("aria-pressed")).toBe("false");
    expect(notifyError).toHaveBeenCalledWith("This bridge does not support watching tasks.");
  });

  it("keeps the comment draft when an older bridge refuses an attachment", async () => {
    carriesAttachments = false;
    await mount();
    const field = host.querySelector("#task-comment");
    field.value = "Keep this draft";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    refuses = { method: "tasks.attach", message: "unknown method: tasks.attach" };
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: { files: [new File(["png"], "shot.png", { type: "image/png" })] } });
    host.querySelector("[data-task-composer]").dispatchEvent(drop);
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalled());
    expect(field.value).toBe("Keep this draft");
    expect(tileNote(host.querySelector(".composer-chip.failed")))
      .toBe("This bridge does not support task attachments.");
    expect(notifyError).toHaveBeenCalledWith(
      "shot.png: This bridge does not support task attachments.",
    );
    expect(host.querySelector('[data-task-composer] button[type="submit"]').disabled).toBe(false);
    notifyError.mockClear();
    host.querySelector('[data-task-composer] button[type="submit"]').click();
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalledWith("Remove the failed attachment before sending this comment."));
    expect(listed("tasks.comment")).toHaveLength(0);
    expect(field.value).toBe("Keep this draft");
    removeTile(host.querySelector(".composer-chip.failed"));
    host.querySelector('[data-task-composer] button[type="submit"]').click();
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
    expect(listed("tasks.comment")[0][1]).toEqual({ task_id: "task-1", body: "Keep this draft" });
  });

  it("does not send a ready file while another attachment has failed", async () => {
    await mount();
    call.mockImplementation(async (method, params) => {
      if (method === "tasks.attach" && params.filename === "bad.png") throw new Error("upload refused");
      if (method === "tasks.attach") return { name: params.filename, path: `/store/${params.filename}`, mime: "image/png", size: 3 };
      return method === "tasks.get" ? answerFor() : {};
    });
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: { files: [
      new File(["png"], "good.png", { type: "image/png" }),
      new File(["png"], "bad.png", { type: "image/png" }),
    ] } });
    host.querySelector("[data-task-composer]").dispatchEvent(drop);
    await vi.waitFor(() => {
      expect(host.querySelector(".composer-chip.ready")).not.toBeNull();
      expect(host.querySelector(".composer-chip.failed")).not.toBeNull();
    });
    host.querySelector('[data-task-composer] button[type="submit"]').click();
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalledWith("Remove the failed attachment before sending this comment."));
    expect(listed("tasks.comment")).toHaveLength(0);
    removeTile(host.querySelector(".composer-chip.failed"));
    host.querySelector('[data-task-composer] button[type="submit"]').click();
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
    expect(listed("tasks.comment")[0][1].attachments).toEqual([
      { name: "good.png", path: "/store/good.png", mime: "image/png", size: 3 },
    ]);
  });

  it("sends a dropped file with the comment, through tasks.attach", async () => {
    await mount({}, { waitForPaint: false });
    await vi.waitFor(() => {
      expect(host.querySelector("[data-task-composer]")).not.toBeNull();
      expect(host.querySelector("#task-comment")?.disabled).toBe(false);
      expect(host.querySelector(".task-composer .composer.attachable")).not.toBeNull();
    });
    call.mockImplementation(async (method) => {
      if (method === "tasks.attach") {
        return { name: "shot.png", path: "/store/abc-shot.png", mime: "image/png", size: 3 };
      }
      return method === "tasks.get" ? answerFor() : {};
    });
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", {
      value: { files: [new File(["png"], "shot.png", { type: "image/png" })] },
    });
    host.querySelector("[data-task-composer]").dispatchEvent(event);
    await vi.waitFor(() => {
      expect(tileName(host.querySelector(".task-composer .composer-chip.ready"))).toBe("shot.png");
      expect(host.querySelector('.task-composer button[type="submit"]')?.disabled).toBe(false);
    });
    expect(listed("tasks.attach")[0][1]).toMatchObject({ project_id: "proj-1", filename: "shot.png" });

    // A comment that is only a screenshot is a comment: the press turns on
    // with an empty box.
    call.mockClear();
    pressEnter(host.querySelector("#task-comment"), { ctrlKey: true });
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
    expect(listed("tasks.comment")[0][1]).toEqual({
      task_id: "task-1",
      body: "",
      attachments: [{ name: "shot.png", path: "/store/abc-shot.png", mime: "image/png", size: 3 }],
    });
  });

  it.each(["done", "closed"])("keeps the draft when a comment races a move to %s", async (status) => {
    let current = "in_progress";
    const label = status === "done" ? "Done" : "Closed";
    const refusal = `Task #1 is ${label}. Change its status to an active status before commenting.`;
    call = vi.fn(async (method) => {
      if (method === "tasks.comment") {
        current = status;
        throw Object.assign(new Error(refusal), { error_code: "task_terminal" });
      }
      return answerFor({ status: current });
    });
    await mount();
    const field = host.querySelector("#task-comment");
    field.value = "Keep this draft";
    field.dispatchEvent(new Event("input"));
    const form = field.form;
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(form.querySelector("[data-task-comment-terminal]").textContent).toContain(label));
    expect(field.value).toBe("Keep this draft");
    expect(form.querySelector('[type="submit"]').disabled).toBe(true);
    expect(host.querySelector("[data-task-status-chip]").disabled).toBe(false);
    expect(notifyError).toHaveBeenCalledWith("Could not add this comment", refusal);
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    expect(listed("tasks.comment")).toHaveLength(1);
    for (const method of ["tasks.update", "tasks.close", "tasks.reopen"]) expect(listed(method)).toHaveLength(0);
  });

  describe.each([{}, { mode: "pull_request" }])("terminal PR composer with mode fields %j", (mode) => {
    it.each([
      ["rejected", "This task is Closed. Reopen the review to comment."],
      ["closed", "This task is Closed. Reopen the review to comment."],
      ["merged", "This review was merged. Comments are off."],
    ])("keeps %s read-only with review-specific guidance", async (status, message) => {
      const taskReply = answerFor({ status: "done", review_summary: {
        ...mode, task_id: "task-1", workspace_id: "workspace-1", version: 2, status,
      } });
      call = vi.fn(async (method) => method === "tasks.get" ? taskReply : {});
      await mount({}, { waitForPaint: false });
      await painted(holds(() => {
        expect(host.querySelector("[data-task-comment-terminal]")?.textContent).toBe(message);
      }), host);
      expect(host.querySelector("#task-comment").readOnly).toBe(true);
      expect(host.querySelector("[data-task-comment-status]").hidden).toBe(true);
    });
  });

  it("allows comments after an explicit move from Closed to Ready", async () => {
    let status = "closed";
    await trackerCache.writeTasksRecord("dev-1", "proj-1", {
      tasks: [], columns: [...columns(), { id: "closed", name: "Closed" }],
    });
    call = vi.fn(async (method, params) => {
      if (method === "tasks.update") status = params.status;
      return answerFor({ status, state: status === "closed" ? "closed" : "open" });
    });
    await mount();
    await host.querySelector("[data-task-comment-status]").click();
    const select = document.querySelector("#task-status");
    expect(select.value).toBe("closed");
    select.value = "ready";
    select.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(host.querySelector("#task-comment").readOnly).toBe(false));
    // The optimistic paint can unlock the composer before the queued RPC starts.
    await called(call, () => listed("tasks.update").length > 0);
    expect(listed("tasks.update")[0][1]).toEqual({ task_id: "task-1", status: "ready" });
    const field = host.querySelector("#task-comment");
    field.value = "My follow-up";
    field.dispatchEvent(new Event("input"));
    field.form.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(listed("tasks.comment")[0][1]).toEqual({
      task_id: "task-1", body: "My follow-up",
    }));
  });

  it("says why a refused comment did not land", async () => {
    await mount();
    const field = host.querySelector("#task-comment");
    field.value = "hello";
    field.dispatchEvent(new Event("input"));
    refuses = { method: "tasks.comment", message: "task is closed" };
    host.querySelector("[data-task-composer]").dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    expect(notifyError).toHaveBeenCalledWith("Could not add this comment", "task is closed");
  });
});

describe("task metadata", () => {
  const metadataWrite = async (act, method = "tasks.update") => {
    call.mockClear();
    await act();
    await called(call, () => listed(method).length > 0);
    await flush();
  };

  const chooseStatus = (status) => {
    host.querySelector("[data-task-status-chip]").click();
    host.querySelector(`.task-meta [data-action="${status}"]`).click();
  };

  it.each([false, true])("closes from Status with the advertised protocol (canonical=%s)", async (canonical) => {
    if (canonical) {
      await trackerCache.writeTasksRecord("dev-1", "proj-1", {
        tasks: [], columns: [...columns(), { id: "closed", name: "Closed" }],
      });
    }
    await mount();
    const expected = canonical ? "tasks.update" : "tasks.close";
    await metadataWrite(() => chooseStatus("closed"), expected);
    expect(listed(expected)[0][1]).toEqual({ task_id: "task-1", ...(canonical ? { status: "closed" } : {}) });
  });

  it("reopens a legacy closed task by choosing its active status", async () => {
    call = vi.fn(async () => answerFor({ state: "closed" }));
    await mount();
    await metadataWrite(() => chooseStatus("in_progress"), "tasks.reopen");
    expect(listed("tasks.reopen")[0][1]).toEqual({ task_id: "task-1" });
  });

  it("moves to the chosen status when cached legacy columns outlive a bridge upgrade", async () => {
    let task = { state: "closed", status: "in_progress" };
    call = vi.fn(async (method, params) => {
      if (method === "tasks.reopen") task = { state: "open", status: "backlog" };
      if (method === "tasks.update") task = { ...task, status: params.status };
      return answerFor(task);
    });
    await mount();
    await metadataWrite(() => chooseStatus("in_progress"));
    expect(listed("tasks.reopen")).toHaveLength(1);
    expect(listed("tasks.update")).toEqual([["tasks.update", { task_id: "task-1", status: "in_progress" }]]);
  });

  it("names the modal and offers one status field", async () => {
    await mount();
    expect(host.querySelector(".task-rail")).toBeNull();
    const info = openTaskInfo(host);
    expect(info.querySelector(`#${info.getAttribute("aria-labelledby")}`).textContent).toBe("Task info");
    expect(info.getAttribute("aria-modal")).toBe("true");
    for (const [id, name] of [["task-status", "Status"], ["task-priority", "Priority"]]) {
      const field = info.querySelector(`#${id}`);
      const label = field.labels[0] || info.querySelector(`#${field.getAttribute("aria-labelledby")}`);
      expect(label?.textContent).toBe(name);
      expect([...info.querySelectorAll("h2, label")].filter((node) => node.textContent === name)).toHaveLength(1);
    }
    expect(info.querySelector("#task-status option[value=closed]").textContent).toBe("Closed");
    expect(info.textContent).not.toMatch(/Comma separated|Enter saves|Closing does not move it to Done/);
  });

  it("moves the task through the status chip, sending only that field", async () => {
    await mount();
    await metadataWrite(() => {
      host.querySelector("[data-task-status-chip]").click();
      host.querySelector('.task-meta [data-action="in_review"]').click();
    });
    expect(listed("tasks.update")[0][1]).toEqual({ task_id: "task-1", status: "in_review" });
  });

  it.each([["#task-status", "status", "in_review"], ["#task-priority", "priority", "high"]])(
    "updates %s from Task info, sending only that field",
    async (selector, field, value) => {
      await mount();
      const select = openTaskInfo(host).querySelector(selector);
      await metadataWrite(() => {
        select.value = value;
        select.dispatchEvent(new Event("change"));
      });
      expect(listed("tasks.update")[0][1]).toEqual({ task_id: "task-1", [field]: value });
    },
  );

  it("adds and removes labels independently", async () => {
    let labels = ["bug"];
    call = vi.fn(async (method, params) => {
      if (method === "tasks.update") labels = params.labels;
      return answerFor({ labels });
    });
    await mount();
    const info = openTaskInfo(host);
    const field = info.querySelector("#task-labels");
    field.value = " ui ";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await metadataWrite(() => field.form.requestSubmit());
    expect(listed("tasks.update")[0][1]).toEqual({ task_id: "task-1", labels: ["bug", "ui"] });
    expect(host.querySelector('.task-meta button[aria-label="Label: ui"]')).not.toBeNull();
    await metadataWrite(() => info.querySelector('button[aria-label="Remove label: bug"]').click());
    expect(listed("tasks.update")[0][1]).toEqual({ task_id: "task-1", labels: ["ui"] });
    expect(host.querySelector('.task-meta button[aria-label="Label: bug"]')).toBeNull();
  });

  it("opens the assignee picker, standing on who holds it", async () => {
    call = vi.fn(async () => answerFor({ assignee: { kind: "agent", agent_id: "agent-1" } }));
    await mount();
    host.querySelector("[data-task-assign]").click();
    await flush();
    expect(openAssigneePicker.mock.calls[0][0].current).toBe("agent:agent-1");
  });

  it("keeps the active status options reachable for a closed task", async () => {
    call = vi.fn(async () => answerFor({ state: "closed" }));
    await mount();
    const info = openTaskInfo(host);
    expect(info.querySelector("#task-status").value).toBe("closed");
    expect(info.querySelector("#task-status option[value=in_progress]")).not.toBeNull();
    expect(info.textContent).not.toContain("Closed tasks keep their column.");
  });
});

describe("the links", () => {
  const linked = async (links) => {
    call = vi.fn(async () => answerFor({ links: { workspace_ids: [], branches: [], commits: [], conversation_ids: [], parent_task_id: null, ...links } }));
    await mount();
    return openTaskInfo(host);
  };

  it("opens the workspace it is being worked in, by that workspace's name", async () => {
    const info = await linked({ workspace_ids: ["ws-1"] });
    const workspace = info.querySelector(".task-link a");
    expect([workspace.textContent, workspace.getAttribute("href")]).toEqual([
      "wire-facade", "#/device/dev-1/project/proj-1/workspace/ws-1/changes",
    ]);
    expect(host.querySelector(".task-page-links a").getAttribute("href")).toBe(workspace.getAttribute("href"));
  });

  it("opens the branch through the branch surface", async () => {
    const info = await linked({ branches: ["build/tasks-spa"] });
    expect(info.querySelector(".task-link a").getAttribute("href"))
      .toBe("#/device/dev-1/project/proj-1/branch/build%2Ftasks-spa/changes");
  });

  // The conversation a dispatch delivered into is one press away.
  it("opens the conversation on the workspace that owns it", async () => {
    const info = await linked({ conversation_ids: ["run-1"] });
    const conversation = info.querySelector(".task-link a");
    expect([conversation.textContent, conversation.getAttribute("href")]).toEqual([
      "wire-facade · conversation", "#/device/dev-1/project/proj-1/workspace/ws-1/changes",
    ]);
    expect(host.querySelector(".task-page-links a").getAttribute("href")).toBe(conversation.getAttribute("href"));
  });

  // No surface is addressed by a bare hash, so a commit is shown as text.
  it("shows a commit as a short hash in Task info", async () => {
    const info = await linked({ commits: ["c8381faa9e1b2c3d4e5f60718293a4b5c6d7e8f9"] });
    expect(info.querySelector(".task-link a")).toBeNull();
    expect(info.querySelector(".task-link").textContent).toBe("c8381fa");
  });

  it("explains links in Task info and omits the empty header line", async () => {
    await mount();
    expect(host.querySelector(".task-page-links")).toBeNull();
    expect(openTaskInfo(host).textContent).toContain("Nothing linked yet");
  });
});

describe("the push", () => {
  it("subscribes the project for tasks", async () => {
    await mount();
    expect(watchers.map((one) => [one.entity, one.kinds])).toEqual([["proj-1", ["tasks"]]]);
  });

  it("asks a bridge that does not carry tasks for no kind at all", async () => {
    carriedKinds = ["state", "thread", "git", "files", "terminals"];
    await mount();
    expect(watchers.map((one) => one.kinds)).toEqual([[]]);
  });

  it("re-reads this task when an item names it", async () => {
    await mount();
    call.mockClear();
    watchers[0].onChanges([{ entity_id: "proj-1", tasks: { task_ids: ["task-1"], truncated: false } }]);
    await flush();
    expect(listed("tasks.get")).toHaveLength(1);
  });

  // The reader is typing a comment when the task moves under them. The page
  // redraws to show the move, and the caret is exactly where it was.
  it("keeps the caret in the comment box across a re-read", async () => {
    await mount();
    const field = host.querySelector("#task-comment");
    field.value = "Reproduced on the phone";
    field.dispatchEvent(new Event("input"));
    const typed = host.querySelector("#task-comment");
    typed.focus();
    typed.setSelectionRange(10, 10);
    call.mockImplementation(async (method) => (method === "tasks.get" ? answerFor({ status: "in_review" }) : {}));
    watchers[0].onChanges([{ entity_id: "proj-1", tasks: { task_ids: ["task-1"], truncated: false } }]);
    await flush();

    const after = host.querySelector("#task-comment");
    expect(host.textContent).toContain("In review");
    expect(after.value).toBe("Reproduced on the phone");
    expect(document.activeElement).toBe(after);
    expect(after.selectionStart).toBe(10);
  });

  // The feed moves every time any agent's state does, and most of those moves
  // change nothing on this page. A page that redrew for each one would drop
  // the reader's caret and scroll as often as agents work.
  it("does not redraw when the feed moves without changing what it shows", async () => {
    await mount();
    const before = host.querySelector("#task-comment");
    before.focus();
    page.feedMoved();
    page.feedMoved();
    expect(host.querySelector("#task-comment")).toBe(before);
    expect(document.activeElement).toBe(before);
  });

  it("leaves an item about another task alone", async () => {
    await mount();
    call.mockClear();
    watchers[0].onChanges([{ entity_id: "proj-1", tasks: { task_ids: ["task-9"], truncated: false } }]);
    await flush();
    expect(listed("tasks.get")).toEqual([]);
  });

  // Truncation means "refetch", so a truncated item is news about everything.
  it("re-reads when the ids were dropped as truncated", async () => {
    await mount();
    call.mockClear();
    watchers[0].onChanges([{ entity_id: "proj-1", tasks: { task_ids: [], truncated: true } }]);
    await flush();
    expect(listed("tasks.get")).toHaveLength(1);
  });
});

// The project agent's rail stands beside this page, so the page says which
// task is open. Only from the READ: the route names an id, and an agent told
// an id and nothing else is no better off.
describe("saying which task is open", () => {
  it("reports the task once it has been read, and not before", async () => {
    const seen = [];
    let settle;
    call = vi.fn((method) => (method === "tasks.get" ? new Promise((resolve) => { settle = resolve; }) : Promise.resolve({})));
    page = mountTaskPage(host, {
      projectId: "proj-1",
      deviceId: "dev-1",
      projectKey: PROJECT_KEY,
      taskId: "task-1",
      callRpc: call,
      catalog: () => ({ providers: [] }),
      refreshCatalog: async () => ({ providers: [] }),
      feed: () => feed,
      navigate: vi.fn(),
      onTaskRead: (task) => seen.push(task),
    });
    await flush();
    expect(seen).toEqual([]);
    settle(answerFor());
    await flush();
    expect(seen.map((one) => [one.number, one.title])).toEqual([[12, "Kanban drag does not persist"]]);
  });

  it("reports it again when a push re-reads it, so a retitled task is not stale", async () => {
    const seen = [];
    await mount({ onTaskRead: (task) => seen.push(task.title) });
    expect(seen).toHaveLength(1);
    watchers[0].onChanges([{ entity_id: "proj-1", tasks: { task_ids: ["task-1"], truncated: false } }]);
    await flush();
    expect(seen.length).toBeGreaterThan(1);
  });
});

// #24. A phone's session dies at the network layer every few minutes and every
// call in flight dies with it. The page had already painted from the cache, so
// "Could not read this task" was a complaint about a copy that was on screen
// the whole time.
describe("a read that fails because the session dropped", () => {
  const WENT = "your device went offline";
  const cached = () =>
    trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", {
      task: task({ id: "task-1", project_id: "proj-1", number: 12, title: "From the cache" }),
      timeline: [],
    });
  const note = () => host.querySelector(".read-wait")?.textContent ?? null;

  // Call through the production scheduler and RPC implementation. Demand stacks
  // distinguish startup repair, mount and reconnect without mocking a reducer.
  const traceReads = async () => {
    const trace = [];
    const scheduler = await import("../src/core/trailingRead.js");
    const schedule = scheduler.trailingRead;
    const spy = vi.spyOn(scheduler, "trailingRead").mockImplementation((read, options) => {
      const run = schedule((...args) => {
        trace.push({ event: "run", session: currentSession?.name ?? null });
        return read(...args);
      }, options);
      return (...args) => {
        trace.push({ event: "demand", stack: new Error().stack });
        return run(...args);
      };
    });
    const rpc = call.getMockImplementation();
    call.mockImplementation((...args) => {
      trace.push({ event: "rpc", method: args[0], session: currentSession?.name ?? null,
        away, reconnecting });
      return rpc(...args);
    });
    return () => {
      console.info("task startup/reconnect trace", JSON.stringify(trace));
      spy.mockRestore();
    };
  };

  const currentCached = async () => {
    const { captureTaskContentRead } = await import("../src/core/taskContentAuthority.js");
    const address = trackerCache.taskAddress("dev-1", "proj-1", "task-1");
    const contentRead = await captureTaskContentRead(address, { revalidate: "full" });
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", answerFor({ title: "Current cached task" }), { contentRead });
    const stored = await trackerCache.readTaskRecord("dev-1", "proj-1", "task-1");
    expect(stored.task.__task_content_cache.header.read_order).toBe(contentRead.readOrder);
    expect(stored.task.__task_content_cache.body.read_order).toBe(contentRead.readOrder);
    expect(stored.task.__task_content_cache.needs_full_refresh).toBe(false);
  };

  it("keeps the cached copy and says nothing", async () => {
    await cached();
    refuses = { method: "tasks.get", message: WENT };
    await mount();
    expect(host.querySelector(".task-page-title").textContent).toBe("From the cache");
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("marks when that copy was read, while the machine is being reconnected to", async () => {
    await cached();
    refuses = { method: "tasks.get", message: WENT };
    await mount();
    expect(note()).toContain("reconnecting");
  });

  it("reads again when the machine is back, with nothing polled in between", async () => {
    await cached();
    refuses = { method: "tasks.get", message: WENT };
    const finishTrace = await traceReads();
    try {
      await mount();
      expect(listed("tasks.get")).toHaveLength(1);
      // More event-loop turns without a device event must not poll or retry.
      await flush();
      expect(listed("tasks.get")).toHaveLength(1);
      refuses = null;
      await reconnect();
      expect(listed("tasks.get")).toHaveLength(2);
      expect(host.querySelector(".task-page-title").textContent).toBe("Kanban drag does not persist");
      expect(note()).toBeNull();
      expect(notifyError).not.toHaveBeenCalled();
    } finally { finishTrace(); }
  });

  it("starts one read from a genuinely current cached full detail", async () => {
    await currentCached();
    away = false; reconnecting = false;
    const finishTrace = await traceReads();
    try {
      await mount();
      expect(listed("tasks.get")).toHaveLength(1);
      expect(host.querySelector(".task-page-title").textContent).toBe("Kanban drag does not persist");
      await flush();
      expect(listed("tasks.get")).toHaveLength(1);
      expect(notifyError).not.toHaveBeenCalled();
    } finally { finishTrace(); }
  });

  it("starts a replacement-session read without waiting for the old startup reply", async () => {
    await currentCached();
    currentSession = { name: "old" };
    away = false; reconnecting = false;
    let oldReply;
    call.mockImplementation((method) => method !== "tasks.get" ? Promise.resolve({})
      : currentSession.name === "old" ? new Promise((resolve) => { oldReply = resolve; })
        : Promise.resolve(answerFor({ title: "Replacement session task" })));
    const finishTrace = await traceReads();
    try {
      await mount();
      expect(listed("tasks.get")).toHaveLength(1);
      expect(oldReply).toBeTypeOf("function");
      currentSession = { name: "replacement" };
      watchers.find(({ entity }) => entity === "proj-1").refresh();
      await vi.waitFor(() => expect(host.querySelector(".task-page-title").textContent).toBe("Replacement session task"));
      expect(listed("tasks.get")).toHaveLength(2);
      oldReply(answerFor({ title: "Obsolete startup reply" }));
      await flush();
      expect(listed("tasks.get")).toHaveLength(2);
      expect(host.querySelector(".task-page-title").textContent).toBe("Replacement session task");
      expect((await trackerCache.readTaskRecord("dev-1", "proj-1", "task-1")).task.title).toBe("Replacement session task");
      expect(notifyError).not.toHaveBeenCalled();
    } finally {
      oldReply?.(answerFor({ title: "Obsolete startup reply" }));
      finishTrace();
    }
  });

  // The bridge answered. The reader has to hear that, dropped session or not.
  it("still says a refusal out loud", async () => {
    await cached();
    refuses = { method: "tasks.get", message: "no such task" };
    await mount();
    expect(notifyError).toHaveBeenCalledWith("Could not read this task", "no such task");
  });

  // Nothing on screen to be quiet about: the wait is the same, but its failure
  // is said.
  it("waits with nothing on screen, then says so when the retry fails too", async () => {
    refuses = { method: "tasks.get", message: WENT };
    await mount();
    expect(notifyError).not.toHaveBeenCalled();
    await reconnect();
    expect(notifyError).toHaveBeenCalledWith("Could not read this task", WENT);
  });
});

// #153: typing into the comment box made the page's scroll jump. Each
// keystroke's draft write came back through the cache and repainted the whole
// page, which stood up a new textarea under the reader's fingers. The box is
// made once per mount and updated in place; nothing the reader typed moves the
// scroller.
describe("typing in the comment box", () => {
  const settle = async () => {
    await new Promise((done) => setTimeout(done, 250)); // past the draft's debounce
    await flush();
  };

  /** Every write to the scroller's position, and every scrollTo on it. */
  const watchScroller = () => {
    const writes = [];
    let top = 0;
    Object.defineProperty(host, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (value) => { writes.push(value); top = value; },
    });
    host.scrollTo = vi.fn();
    const windowScroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    return { writes, scrollTo: host.scrollTo, windowScroll };
  };

  const typeKey = (field, key) => {
    const at = field.selectionStart;
    field.value = field.value.slice(0, at) + key + field.value.slice(field.selectionEnd);
    field.setSelectionRange(at + 1, at + 1);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  };

  it("keeps one textarea, its focus and its caret, and never moves the scroller", async () => {
    await mount();
    await settle();
    const field = host.querySelector("#task-comment");
    field.focus();
    const scroller = watchScroller();

    for (const key of "abc") {
      typeKey(field, key);
      await settle();
      expect(host.querySelector("#task-comment")).toBe(field);
      expect(document.activeElement).toBe(field);
    }

    expect(field.value).toBe("abc");
    expect(field.selectionStart).toBe(3);
    expect(field.selectionEnd).toBe(3);
    expect(scroller.writes).toEqual([]);
    expect(scroller.scrollTo).not.toHaveBeenCalled();
    expect(scroller.windowScroll).not.toHaveBeenCalled();
    scroller.windowScroll.mockRestore();
  });

  it("turns the send press on with the first character, without a repaint", async () => {
    await mount();
    await settle();
    const field = host.querySelector("#task-comment");
    const send = host.querySelector('.task-composer button[type="submit"]');
    expect(send.disabled).toBe(true);
    typeKey(field, "a");
    expect(send.disabled).toBe(false);
    await settle();
    expect(host.querySelector('.task-composer button[type="submit"]')).toBe(send);
  });

  it("keeps the node, the draft and the caret when a comment is pushed mid-sentence", async () => {
    await mount();
    await settle();
    const field = host.querySelector("#task-comment");
    field.focus();
    for (const key of "Half a") typeKey(field, key);
    field.setSelectionRange(4, 4);
    const scroller = watchScroller();

    const pushed = [...TIMELINE, comment({ id: "tc-3", created_at: "2026-08-21T10:04:00Z", body: "Pushed while typing." })];
    call.mockImplementation(async (method) => (method === "tasks.get" ? answerFor({}, pushed) : {}));
    watchers[0].onChanges([{ entity_id: "proj-1", tasks: { task_ids: ["task-1"], truncated: false } }]);
    await settle();

    expect(host.textContent).toContain("Pushed while typing.");
    expect(host.querySelector("#task-comment")).toBe(field);
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("Half a");
    expect(field.selectionStart).toBe(4);
    expect(scroller.writes).toEqual([]);
    scroller.windowScroll.mockRestore();
  });

  it("keeps the rows already on screen when a comment is pushed", async () => {
    await mount();
    await settle();
    const rows = [...host.querySelectorAll(".task-entry")];
    const pushed = [...TIMELINE, comment({ id: "tc-3", created_at: "2026-08-21T10:04:00Z", body: "Pushed." })];
    call.mockImplementation(async (method) => (method === "tasks.get" ? answerFor({}, pushed) : {}));
    watchers[0].onChanges([{ entity_id: "proj-1", tasks: { task_ids: ["task-1"], truncated: false } }]);
    await settle();
    const after = [...host.querySelectorAll(".task-entry")];
    expect(after).toHaveLength(rows.length + 1);
    rows.forEach((row, at) => expect(after[at]).toBe(row));
    expect(after.at(-1).textContent).toContain("Pushed.");
  });

  it("clears the box after a send, and restores a saved draft on remount", async () => {
    await mount();
    await settle();
    const field = host.querySelector("#task-comment");
    typeKey(field, "x");
    await settle();
    page.dispose();
    await mount();
    await settle();
    expect(host.querySelector("#task-comment").value).toBe("x");
    const kept = host.querySelector("#task-comment");
    host.querySelector("[data-task-composer]").dispatchEvent(new Event("submit", { cancelable: true }));
    await settle();
    expect(listed("tasks.comment")[0][1].body).toBe("x");
    expect(host.querySelector("#task-comment")).toBe(kept);
    expect(kept.value).toBe("");
    expect(kept.disabled).toBe(false);
    expect(host.querySelector('.task-composer button[type="submit"]').disabled).toBe(true);
  });

  it("keeps the timeline's nodes when only the draft changed", async () => {
    await mount();
    await settle();
    const timeline = host.querySelector(".task-timeline");
    const head = host.querySelector(".task-page-head");
    typeKey(host.querySelector("#task-comment"), "x");
    await settle();
    expect(host.querySelector(".task-timeline")).toBe(timeline);
    expect(host.querySelector(".task-page-head")).toBe(head);
  });
});

// #153 review round 1: the three ways the box or the page still moved.
describe("the comment box across what arrives while typing", () => {
  const settle = async () => {
    await new Promise((done) => setTimeout(done, 250));
    await flush();
  };
  const typeText = (field, text) => {
    for (const key of text) {
      const at = field.selectionStart;
      field.value = field.value.slice(0, at) + key + field.value.slice(field.selectionEnd);
      field.setSelectionRange(at + 1, at + 1);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
  };

  it("keeps the paperclip and textarea in place across a late greeting", async () => {
    carriesAttachments = false;
    await mount();
    await settle();
    const field = host.querySelector("#task-comment");
    field.focus();
    typeText(field, "typed before the greeting");
    const clip = host.querySelector(".task-composer .composer-attach");
    const tray = host.querySelector(".task-composer .composer-tray");
    expect(clip).not.toBeNull();

    carriesAttachments = true;
    page.feedMoved();
    expect(host.querySelector("#task-comment")).toBe(field);
    expect(field.isConnected).toBe(true);
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("typed before the greeting");
    expect(field.closest(".composer.composer-row.attachable.composer-glass")).not.toBeNull();
    expect(host.querySelector(".task-composer .composer-attach")).not.toBeNull();
    expect(host.querySelector(".task-composer .composer-attach")).toBe(clip);
    expect(host.querySelector(".task-composer .composer-tray")).toBe(tray);

    // The controls hung on late are wired: a dropped file goes up and rides
    // the comment.
    call.mockImplementation(async (method) => {
      if (method === "tasks.attach") return { name: "shot.png", path: "/store/shot.png", mime: "image/png", size: 3 };
      return method === "tasks.get" ? answerFor() : {};
    });
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: { files: [new File(["png"], "shot.png", { type: "image/png" })] } });
    host.querySelector("[data-task-composer]").dispatchEvent(drop);
    await vi.waitFor(() => expect(host.querySelector(".task-composer .composer-chip.ready")).not.toBeNull());

    // A new greeting cannot remove controls or draft state from this page.
    carriesAttachments = false;
    page.feedMoved();
    expect(host.querySelector("#task-comment")).toBe(field);
    expect(host.querySelector(".task-composer .composer-attach")).toBe(clip);
    expect(host.querySelector(".task-composer .composer-tray")).toBe(tray);
    expect(field.closest(".composer")).not.toBeNull();
    carriesAttachments = true;
    page.feedMoved();
    expect(host.querySelector("#task-comment")).toBe(field);
    expect(host.querySelector(".task-composer .composer-tray")).toBe(tray);
    expect(host.querySelectorAll(".task-composer .composer-attach")).toHaveLength(1);

    call.mockClear();
    host.querySelector("[data-task-composer]").dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
    expect(listed("tasks.comment")[0][1]).toEqual({
      task_id: "task-1",
      body: "typed before the greeting",
      attachments: [{ name: "shot.png", path: "/store/shot.png", mime: "image/png", size: 3 }],
    });
  });

  /** A paste, and what the browser does with it when nobody cancels it: the
   *  text goes in at the caret. jsdom does no default actions, so the test
   *  does this one. Answers whether the paste was cancelled. */
  const paste = (field, text) => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { files: [], items: [], getData: (type) => (type === "text/plain" ? text : "") } });
    field.dispatchEvent(event);
    if (event.defaultPrevented) return true;
    typeText(field, text);
    return false;
  };
  const dropFile = (form) => {
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { files: [new File(["png"], "shot.png", { type: "image/png" })] } });
    form.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const attachAnswers = () => call.mockImplementation(async (method) => {
    if (method === "tasks.attach") return { name: "shot.png", path: "/store/shot.png", mime: "image/png", size: 3 };
    return method === "tasks.get" ? answerFor() : {};
  });

  it("takes pastes and drops as files before any capability greeting", async () => {
    carriesAttachments = false;
    await mount();
    await settle();
    attachAnswers();
    const field = host.querySelector("#task-comment");
    const form = host.querySelector("[data-task-composer]");
    field.focus();
    expect(host.querySelector(".task-composer .composer-attach")).not.toBeNull();

    expect(paste(field, "y".repeat(1300)), "the long paste went in as text").toBe(true);
    expect(dropFile(form)).toBe(true);
    await vi.waitFor(() => expect(host.querySelectorAll(".task-composer .composer-chip.ready")).toHaveLength(2));
    expect(listed("tasks.attach").map(([, params]) => params.filename)).toEqual(["pasted-text-1.txt", "shot.png"]);
    expect(field.value).toBe("");
    expect(host.querySelector("#task-comment")).toBe(field);
  });

  it("keeps the selection and the field's scroll when another tab writes a different draft", async () => {
    const { writeUiRecord } = await import("../src/core/localUiStore.js");
    const { uiAddress } = await import("../src/core/localUiState.js");
    const address = uiAddress({ deviceId: "dev-1", entityId: "task-1", view: "tracker-task", kind: "draft", sub: "proj-1" });
    await mount();
    await settle();
    const field = host.querySelector("#task-comment");
    let fieldScroll = 0;
    Object.defineProperty(field, "scrollTop", { configurable: true, get: () => fieldScroll, set: (value) => { fieldScroll = value; } });
    field.focus();
    typeText(field, "abcdef");
    await settle(); // persisted, and its own echo painted
    field.setSelectionRange(2, 4);
    fieldScroll = 40;

    await writeUiRecord(address, { body: "abcdefgh" }, { source: "another-tab", sequence: 1 });
    await settle();
    expect(host.querySelector("#task-comment")).toBe(field);
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("abcdefgh");
    expect([field.selectionStart, field.selectionEnd]).toEqual([2, 4]);
    expect(fieldScroll).toBe(40);

    // A shorter draft clamps the selection to what it holds.
    field.setSelectionRange(5, 7);
    await writeUiRecord(address, { body: "abc" }, { source: "another-tab", sequence: 2 });
    await settle();
    expect(field.value).toBe("abc");
    expect([field.selectionStart, field.selectionEnd]).toEqual([3, 3]);
  });

  it("clears a deleted unread row while keeping the floating button mounted", async () => {
    carriesWatching = true;
    const users = Array.from({ length: 20 }, (_, at) =>
      comment({ id: `tc-01M37FGQD48628P29BG1A4B${String(at).padStart(3, "0")}`, author: { kind: "user" } }));
    const agent = comment({ id: "tc-01M37FGQD48628P29BG1A4BZZZ", author: { kind: "agent", agent_id: "agent-1" } });
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", {
      task: task({ id: "task-1", project_id: "proj-1", read_through: users.at(-1).id }),
      timeline: [...users, agent],
    });
    call = vi.fn((method) => method === "tasks.get" ? new Promise(() => {}) : Promise.resolve({}));
    await mount({}, { waitForPaint: false });
    await vi.waitFor(() => expect(host.querySelector(".task-unread-line")).not.toBeNull());
    const jump = host.querySelector(".timeline-edge-pill");
    const rows = [...host.querySelectorAll(".task-entry")];

    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", {
      task: task({ id: "task-1", project_id: "proj-1", read_through: users.at(-1).id }),
      timeline: users,
    });
    await vi.waitFor(() => expect(host.querySelector(".task-unread-line")).toBeNull());
    expect(host.querySelector(".new-messages-dock").hidden).toBe(true);
    expect(host.querySelector(".timeline-edge-pill")).toBe(jump);
    expect([...host.querySelectorAll(".task-entry")]).toEqual(rows.slice(0, 20));
  });
});


describe("work-task review entry", () => {
  beforeEach(async () => {
    const { rememberReviewSupport } = await import("../src/core/taskReviewSupport.js");
    await rememberReviewSupport("dev-1", { reviews: { forTask: true } });
  });
  it("paints only its exact cached parent projection and reacts to its status updates", async () => {
    const linked = { task_id: "child-review", number: 71, parent_task_id: "task-1", version: 1, status: "open" };
    const work = answerFor({ links: { workspace_ids: ["ws-1"] }, linked_reviews: [linked] });
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", work);
    const cache = await import("../src/core/localCache.js");
    const scan = vi.spyOn(cache, "cachedRecords");
    call = vi.fn(() => new Promise(() => {}));
    await mount();
    expect(host.querySelector('[data-work-task-review]')?.textContent).toBe("Review #71 · Open");
    expect(host.querySelector('[data-work-task-review]').getAttribute("href")).toBe("#/device/dev-1/project/proj-1/tasks/child-review");
    const chip = host.querySelector('[data-work-task-review]');
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "unrelated", answerFor({ id: "unrelated" }));
    await flush();
    expect(host.querySelector('[data-work-task-review]')).toBe(chip);
    expect(scan.mock.calls.filter(([address]) => ["tracker-task", "tracker-tasks"].includes(address.kind))).toHaveLength(0);
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", { ...work, task: {
      ...work.task, linked_reviews: [{ ...linked, version: 2, status: "approved" }],
    } });
    await vi.waitFor(() => expect(host.querySelector('[data-work-task-review]')?.textContent).toBe("Review #71 · Approved"));
    scan.mockRestore();
  });

  it("moves a review from mounted parent A to mounted parent B through their own cached projections", async () => {
    const linked = { task_id: "child-review", number: 71, parent_task_id: "task-1", version: 1, status: "open" };
    const work = answerFor({ links: { workspace_ids: ["ws-1"] }, linked_reviews: [linked] });
    const otherWork = answerFor({ id: "task-2", linked_reviews: [] });
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", work);
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-2", otherWork);
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "child-review", answerFor({ id: "child-review", number: 71,
      links: { parent_task_id: "task-1" }, review_summary: linked }));
    call = vi.fn(() => new Promise(() => {}));
    await mount();
    const otherFrame = document.createElement("iframe");
    document.body.append(otherFrame);
    const otherHost = otherFrame.contentDocument.createElement("div");
    otherFrame.contentDocument.body.append(otherHost);
    const otherPage = mountTaskPage(otherHost, {
      projectId: "proj-1", deviceId: "dev-1", projectKey: PROJECT_KEY, taskId: "task-2", callRpc: call,
      catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }), feed: () => feed, navigate: vi.fn(),
    });
    try {
      await vi.waitFor(() => expect(otherHost.querySelector('.task-page-title')).not.toBeNull());
      expect(host.querySelector('[data-work-task-review]')).not.toBeNull();
      expect(otherHost.querySelector('[data-work-task-review]')).toBeNull();
      const { linked_reviews: _removed, ...unlinkedTask } = work.task;
      await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", { ...work, task: unlinkedTask });
      await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-2", { ...otherWork, task: {
        ...otherWork.task, linked_reviews: [{ ...linked, parent_task_id: "task-2" }],
      } });
      await vi.waitFor(() => expect(host.querySelector('[data-work-task-review]')).toBeNull());
      await vi.waitFor(() => expect(otherHost.querySelector('[data-work-task-review]')?.textContent).toBe("Review #71 · Open"));
      expect(host.querySelector("[data-task-request-review]").hidden).toBe(false);
    } finally { otherPage.dispose(); otherFrame.remove(); }
  });

  it.each([false, true])("does not scan project task history or observe unrelated details on an older bridge or review task: %j", async (reviewTask) => {
    const { rememberReviewSupport } = await import("../src/core/taskReviewSupport.js");
    await rememberReviewSupport("dev-1", { reviews: { forTask: reviewTask } });
    const own = answerFor(reviewTask ? { review_summary: { task_id: "task-1", status: "open", version: 1 } } : {});
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", own);
    const cache = await import("../src/core/localCache.js");
    const observe = vi.spyOn(cache, "subscribeCache");
    const scan = vi.spyOn(cache, "cachedRecords");
    call = vi.fn(() => new Promise(() => {}));
    await mount();
    expect(host.querySelector('[data-work-task-review]')).toBeNull();
    expect(observe.mock.calls.filter(([address]) => address.kind === "tracker-task" && !address.sub)).toHaveLength(0);
    expect(observe.mock.calls.filter(([address]) => address.kind === "tracker-tasks").map(([address]) => address))
      .toEqual([trackerCache.tasksAddress("dev-1", "proj-1")]);
    expect(scan.mock.calls.filter(([address]) => ["tracker-task", "tracker-tasks"].includes(address.kind))).toHaveLength(0);
    observe.mockRestore(); scan.mockRestore();
  });

  it("refreshes the parent projection when the parent task is invalidated", async () => {
    const linked = { task_id: "child-review", number: 71, parent_task_id: "task-1", version: 1, status: "open" };
    const work = answerFor({ linked_reviews: [linked] });
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", work);
    call = vi.fn(async (method) => method === "tasks.get" ? work : {});
    await mount();
    expect(host.querySelector('[data-work-task-review]')?.textContent).toBe("Review #71 · Open");
    call.mockImplementation(async (method) => method === "tasks.get" ? answerFor({ linked_reviews: [{ ...linked, version: 2, status: "merged" }] }) : {});
    watchers[0].onChanges([{ entity_id: "proj-1", tasks: { task_ids: ["task-1"] } }]);
    await vi.waitFor(() => expect(host.querySelector('[data-work-task-review]')?.textContent).toBe("Review #71 · Merged"));
  });

  it("points tasks without a review to the linked workspace Changes", async () => {
    const work = answerFor({ links: { workspace_ids: ["ws-1"] } });
    await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", work);
    call = vi.fn(() => new Promise(() => {}));
    await mount();
    const request = host.querySelector("[data-task-request-review]");
    expect(request.hidden).toBe(false);
    expect(request.textContent).toBe("Request review");
    expect(request.getAttribute("aria-label")).toBe("Request review from @wire-facade");
    expect(host.querySelector(".task-work-review-hint")).toBeNull();
  });
});

it("requests a new snapshot for an open task on a truncated push", async () => {
  durable.owns = true;
  await mount();
  durable.wake.mockClear();
  watchers.at(-1).onChanges([{ entity_id: "proj-1", tasks: { task_ids: [], truncated: true } }]);
  await vi.waitFor(() => expect(durable.wake).toHaveBeenCalledWith("dev-1", expect.any(Function), ["task-1"]));
  expect(listed("tasks.get")).toHaveLength(0);
});

it("durable ownership registers detail and prevents the legacy detail writer", async () => {
  durable.owns = true;
  await mount();
  expect(durable.register).toHaveBeenCalledWith(expect.objectContaining({ deviceId: "dev-1", projectId: "proj-1",
    scope: { kind: "task", task_id: "task-1" } }));
  expect(listed("tasks.get")).toHaveLength(0);
  expect(durable.wake).toHaveBeenCalled();
  page.dispose(); page = null;
  expect(durable.release).toHaveBeenCalled();
});
it("repaints mounted task status choices from a columns-only cache publication", async () => {
  await mount();
  const labels = () => [...host.querySelectorAll(".task-meta [role=menuitemradio]")].map((option) => option.textContent);
  expect(labels()).toContain("In progress");
  call.mockClear();
  const local = await import("../src/core/localCache.js");
  const { projectColumnsAddress } = await import("../src/core/projectColumnsCache.js");
  await local.writeCached(projectColumnsAddress("dev-1", "proj-1"), {
    columns: [{ id: "custom", name: "New column" }, { id: "in_progress", name: "Building" }], columns_read_order: Date.now(),
  });
  await vi.waitFor(() => expect(labels()).toEqual(["New column", "Building", "Closed"]), { timeout: 5000 });
  expect(host.querySelector("[data-task-status-chip]").getAttribute("aria-label")).toBe("Status: Building");
  expect(listed("tasks.get")).toHaveLength(0);
});
it("reads offline task status choices independently of a missing whole-list record", async () => {
  durable.owns = true;
  const local = await import("../src/core/localCache.js");
  const { projectColumnsAddress } = await import("../src/core/projectColumnsCache.js");
  const whole = trackerCache.tasksAddress("dev-1", "proj-1");
  await local.deleteCached([whole]);
  await local.writeCached(trackerCache.taskAddress("dev-1", "proj-1", "task-1"), answerFor());
  await local.writeCached(projectColumnsAddress("dev-1", "proj-1"), {
    columns: [{ id: "in_progress", name: "Building" }], columns_read_order: 100,
  });
  await mount();
  const labels = () => [...host.querySelectorAll(".task-meta [role=menuitemradio]")].map((option) => option.textContent);
  expect(labels()).toEqual(["Building", "Closed"]);
  await local.writeCached(projectColumnsAddress("dev-1", "proj-1"), {
    columns: [{ id: "custom", name: "New column" }, { id: "in_progress", name: "Updated" }], columns_read_order: 101,
  });
  await vi.waitFor(() => expect(labels()).toEqual(["New column", "Updated", "Closed"]));
  expect(await local.readCanonicalCached(whole)).toBeUndefined();
  expect(call).not.toHaveBeenCalled();
});
it("observes late embedded project columns without replacing a cached task detail", async () => {
  const local = await import("../src/core/localCache.js");
  const { projectColumnsAddress } = await import("../src/core/projectColumnsCache.js");
  const whole = trackerCache.tasksAddress("dev-1", "proj-1");
  const detailAddress = trackerCache.taskAddress("dev-1", "proj-1", "task-1");
  const metadata = projectColumnsAddress("dev-1", "proj-1");
  await local.deleteCached([whole, metadata]);
  await local.writeCached(detailAddress, answerFor({ title: "Cached detail title", body: "Keep the detail body." }));
  call = vi.fn(() => new Promise(() => {}));
  await mount();
  const labels = () => [...host.querySelectorAll(".task-meta [role=menuitemradio]")].map((option) => option.textContent);
  expect(labels()).toEqual(["Backlog", "Ready", "In progress", "In review", "Done", "Closed"]);
  expect(await local.readCanonicalCached(whole)).toBeUndefined();
  expect(await local.readCanonicalCached(metadata)).toBeUndefined();
  const before = await local.readCanonicalCached(detailAddress);
  call.mockClear();
  await local.writeCached(whole, {
    tasks: [task({ id: "task-1", project_id: "proj-1", title: "List replica title", body: "List replica body" })],
    columns: [{ id: "custom", name: "New column" }, { id: "in_progress", name: "Building" }],
  });
  await vi.waitFor(() => expect(labels()).toEqual(["New column", "Building", "Closed"]));
  expect(host.querySelector(".task-page-title").textContent).toBe("Cached detail title");
  expect(host.querySelector(".task-page-body").textContent).toContain("Keep the detail body.");
  expect(await local.readCanonicalCached(detailAddress)).toEqual(before);
  expect(await local.readCanonicalCached(metadata)).toBeUndefined();
  expect(call).not.toHaveBeenCalled();
});

it("archived task page keeps navigation and disables its real editors", async () => {
  const { writeCached } = await import("../src/core/localCache.js");
  await writeCached({ deviceId: "dev-1", entityId: "", kind: "projects" }, [{ project_id: "proj-1", name: "Old line", archived_at: 1 }]);
  await mount();
  await vi.waitFor(() => expect(host.querySelector("[data-project-archived]")).not.toBeNull());
  const info = openTaskInfo(host);
  expect(info.querySelector("#task-status").disabled).toBe(true);
  expect(host.querySelector("textarea").disabled).toBe(true);
  expect(listed("tasks.close")).toHaveLength(0);
});

it("shows cached identity while detail is held and keeps a newer cache write", async () => {
  const cached = answerFor({ title: "Cached title", body: "Private detail" });
  await trackerCache.writeTasksRecord("dev-1", "proj-1", trackerCache.tasksRecord([cached.task], columns()));
  let release;
  call = vi.fn((method) => method === "tasks.get"
    ? new Promise((done) => { release = done; }) : Promise.resolve({}));
  await mount({}, { waitForPaint: false });
  await vi.waitFor(() => expect(listed("tasks.get")).toHaveLength(1));
  await vi.waitFor(() => expect(host.querySelector(".task-page-title")?.textContent).toBe("Cached title"));
  expect(host.textContent).toContain("#12");
  expect(host.textContent).toContain("In progress");
  expect(host.textContent).not.toContain("Private detail");
  expect(host.querySelector(".task-composer")).toBeNull();
  expect(listed("tasks.read_through")).toHaveLength(0);

  const current = answerFor({ title: "A newer push", updated_at: "2026-08-22T00:00:00Z" });
  await trackerCache.writeTaskRecord("dev-1", "proj-1", "task-1", current);
  await vi.waitFor(() => expect(host.querySelector(".task-page-title")?.textContent).toBe("A newer push"));
  release(cached);
  await flush();
  expect(host.querySelector(".task-page-title").textContent).toBe("A newer push");
});
