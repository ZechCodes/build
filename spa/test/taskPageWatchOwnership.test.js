// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBDatabase, IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { task, taskSecretDetail } from "./trackerWireFixture.js";
import { announced, called, holds, painted } from "./waits.js";

const lifetime = vi.hoisted(() => ({ session: "page-watch-session", invalidations: [], secretDetail: false }));
vi.mock("../src/core/deviceReconnect.js", () => ({
  deviceSession: () => lifetime.session,
  deviceWatch: () => ({ away: () => false, reconnecting: () => false, moved: () => () => {} }),
}));
vi.mock("../src/core/changeEvents.js", () => ({
  onBridgeGreeted: () => () => {}, disarmChangeEvents() {},
  bridgeCapabilities: () => ({ tasks: { secretAttachments: lifetime.secretDetail }, changes: { subscriptions: true, kinds: ["tasks"] } }),
  watchChanges: (options) => {
    if (options.onChanges) lifetime.invalidations.push(options.onChanges);
    return { dispose() {} };
  },
}));
vi.mock("../src/core/notify.js", () => ({ notifyError: vi.fn() }));

const deviceId = "native-page-watch", projectId = "proj-1", taskId = "task-42";
const scope = { deviceId, projectId };
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const watchCallOptions = { signal: expect.any(AbortSignal) };
const waitForCalls = (mock, assertion) => called(mock, holds(assertion));
const waitForWatchRpc = (call, method) => waitForCalls(call, () =>
  expect(call).toHaveBeenCalledWith(method, { task_id: taskId }, watchCallOptions));
const waitForWatchPaint = (host, watching) => painted(
  (root) => root.querySelector(`.rail-watch[aria-pressed="${watching}"]`), host,
);
const waitForFenceToSettle = () => announced(
  (listener) => runtime.fence.subscribeTaskMutations(deviceId, listener),
  () => runtime.fence.taskMutationsPending(deviceId) === 0,
);
let page, runtime, response;

beforeEach(async () => {
  vi.resetModules();
  lifetime.session = "page-watch-session";
  lifetime.invalidations = [];
  lifetime.secretDetail = false;
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = '<div id="watch-page"></div>';
  await import("../src/core/trackerTaskPage.js");
});
afterEach(() => {
  page?.dispose();
  response?.resolve({});
  vi.restoreAllMocks();
});

async function mountPage(observeReads = false) {
  runtime = {
    tracker: await import("../src/core/trackerCache.js"),
    content: await import("../src/core/taskContentAuthority.js"),
    watch: await import("../src/core/taskWatchAuthority.js"),
    fence: await import("../src/core/taskMutationFence.js"),
  };
  const completedReads = [];
  if (observeReads) {
    const trailing = await import("../src/core/trailingRead.js"), original = trailing.trailingRead;
    vi.spyOn(trailing, "trailingRead").mockImplementation((reader, options) => original((...args) => {
      const done = Promise.resolve(reader(...args));
      if (reader.name === "readTask") completedReads.push(done);
      return done;
    }, options));
  }
  const address = runtime.tracker.taskAddress(deviceId, projectId, taskId);
  const row = task({ id: taskId, project_id: projectId, number: 42, watched: false, trackers: [], read_through: "tc-10" });
  const contentRead = await runtime.content.captureTaskContentRead(address, { revalidate: "full" });
  await runtime.tracker.writeTaskRecord(deviceId, projectId, taskId, runtime.tracker.taskRecord(row, []), { contentRead });
  const writeTaskRecord = runtime.tracker.writeTaskRecord;
  const writer = vi.spyOn(runtime.tracker, "writeTaskRecord").mockImplementation(writeTaskRecord);
  response = deferred();
  const call = vi.fn((method) => method === "tasks.get" ? Promise.resolve({ task: row, timeline: [] }) : response.promise);
  const { mountTaskPage } = await import("../src/core/trackerTaskPage.js");
  const host = document.querySelector("#watch-page");
  page = mountTaskPage(host, { ...scope, taskId, projectKey: `${deviceId}|${projectId}`, callRpc: call,
    catalog: () => ({ providers: [] }), feed: () => ({ items: [], projects: [], workspaces: [] }) });
  await waitForCalls(writer, () => expect(writer).toHaveBeenCalledTimes(1));
  await writer.mock.results[0].value;
  await painted((root) => root.querySelector(".rail-watch"), host);
  return { address, row, call, host, completedReads, button: () => host.querySelector(".rail-watch") };
}

it("does not dispatch a native page watch when shared owner registration refuses", async () => {
  const mounted = await mountPage();
  const begin = vi.spyOn(runtime.watch, "beginTaskWatchMutation").mockResolvedValue(null);
  mounted.button().click();
  await waitForCalls(begin, () => expect(begin).toHaveBeenCalledTimes(1));
  await waitForFenceToSettle();
  expect(mounted.call.mock.calls.filter(([method]) => method === "tasks.watch")).toHaveLength(0);
  expect(mounted.button().getAttribute("aria-pressed")).toBe("false");
});

it("registers a native page watch before RPC so an independent cache reader observes its shared pending fence", async () => {
  const databases = new Set(), original = IDBDatabase.prototype.transaction;
  vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (...args) {
    databases.add(this);
    return original.apply(this, args);
  });
  const mounted = await mountPage();
  const begin = vi.spyOn(runtime.watch, "beginTaskWatchMutation");
  mounted.button().click();
  await waitForWatchRpc(mounted.call, "tasks.watch");
  expect(begin).toHaveBeenCalledWith(scope, taskId, { paintReplicas: true, accept: expect.any(Function) });
  expect(runtime.fence.taskMutationsPending(deviceId)).toBeGreaterThan(0);
  const firstConnections = new Set(databases);
  vi.resetModules();
  const outsideContent = await import("../src/core/taskContentAuthority.js");
  const outsideFence = await import("../src/core/taskMutationFence.js");
  const outsideCache = await import("../src/core/localCache.js");
  expect((await outsideCache.readCached(mounted.address)).value.task.watched).toBe(true);
  expect(outsideFence.taskMutationsPending(deviceId)).toBe(0);
  const contentRead = await outsideContent.captureTaskContentRead(mounted.address, { revalidate: "full" });
  expect([...databases].some((database) => !firstConnections.has(database))).toBe(true);
  expect(contentRead.ticket.watchPending).toBe(true);
  response.resolve({ task: { ...mounted.row, watched: true, watch_started_after: "" } });
  await waitForFenceToSettle();
  expect(mounted.call.mock.calls.filter(([method]) => method === "tasks.watch")).toHaveLength(1);
});

it("accepts a press on reopen with an orphaned page watch owner", async () => {
  const mounted = await mountPage();
  const orphan = await runtime.watch.beginTaskWatchMutation(scope, taskId, { paintReplicas: true });
  expect(orphan).not.toBeNull();
  page.dispose();
  vi.resetModules();
  const { mountTaskPage } = await import("../src/core/trackerTaskPage.js");
  const outsideWatch = await import("../src/core/taskWatchAuthority.js");
  const outsideCache = await import("../src/core/localCache.js");
  const host = mounted.host;
  host.replaceChildren();
  const call = vi.fn((method) => method === "tasks.unwatch"
    ? Promise.resolve({ task: { ...mounted.row, watched: false } }) : new Promise(() => {}));
  page = mountTaskPage(host, { ...scope, taskId, projectKey: `${deviceId}|${projectId}`, callRpc: call,
    catalog: () => ({ providers: [] }), feed: () => ({ items: [], projects: [], workspaces: [] }) });
  await waitForWatchPaint(host, true);
  expect(mounted.button().disabled).toBe(false);
  mounted.button().click();
  await waitForWatchRpc(call, "tasks.unwatch");
  await announced((listener) => outsideCache.subscribeCache(outsideWatch.taskWatchControlAddress(scope), listener),
    holds(async () => expect(await outsideWatch.readTaskWatchState(scope)).toMatchObject({ pendingCount: 0 })));
  expect((await runtime.tracker.readTaskRecord(deviceId, projectId, taskId)).task.watched).toBe(false);
});

it.each(["never answers", "executes last"])("settles a press from a second live tab when the first tab's RPC %s", async (firstReply) => {
  const tails = new Map();
  const request = vi.fn((key, work) => {
    const next = (tails.get(key) || Promise.resolve()).then(work);
    tails.set(key, next.catch(() => {}));
    return next;
  });
  const first = await mountPage();
  first.call.mockImplementation((method) => method === "tasks.watch" ? response.promise : new Promise(() => {}));
  const firstPage = page;
  let bridgeWatched = false;
  const { tasksRecord, writeTasksRecord } = runtime.tracker;
  await writeTasksRecord(deviceId, projectId, tasksRecord([first.row], []));
  const locks = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request } });
  try {
    first.button().click();
    await waitForWatchRpc(first.call, "tasks.watch");
    vi.resetModules();
    const { mountTaskPage } = await import("../src/core/trackerTaskPage.js");
    const outsideTracker = await import("../src/core/trackerCache.js");
    const outsideCache = await import("../src/core/localCache.js");
    const outsideContent = await import("../src/core/taskContentAuthority.js");
    const root = document.createElement("div");
    document.body.append(root);
    const host = document.createElement("div");
    root.attachShadow({ mode: "open" }).append(host);
    const call = vi.fn((method) => {
      if (method === "tasks.unwatch") return Promise.resolve({ task: { ...first.row, title: "From the second tab", watched: bridgeWatched } });
      if (method === "tasks.list") return Promise.resolve({ tasks: [{ ...first.row, watched: bridgeWatched }] });
      return new Promise(() => {});
    });
    page = mountTaskPage(host, { ...scope, taskId, projectKey: `${deviceId}|${projectId}`, callRpc: call,
      catalog: () => ({ providers: [] }), feed: () => ({ items: [], projects: [], workspaces: [] }) });
    const button = () => host.querySelector(".rail-watch");
    await waitForWatchPaint(host, true);
    button().click();
    await waitForWatchRpc(call, "tasks.unwatch");
    await announced((listener) => outsideCache.subscribeCache(first.address, listener),
      holds(async () => expect((await outsideTracker.readTaskRecord(deviceId, projectId, taskId)).task)
        .toMatchObject({ watched: false, title: "From the second tab" })));
    expect((await outsideTracker.readTaskRecord(deviceId, projectId, taskId)).task)
      .not.toHaveProperty("__task_watch_intent");
    expect(runtime.fence.taskMutationsPending(deviceId)).toBeGreaterThan(0);
    expect(request.mock.calls.filter(([key]) => key.startsWith("build.taskPageWatch."))).toEqual([]);

    if (firstReply === "executes last") {
      // The bridge applies the older watch after the newer unwatch has settled.
      bridgeWatched = true;
      response.resolve({ task: { ...first.row, watched: bridgeWatched } });
      await waitForFenceToSettle();
      expect((await outsideTracker.readTasksRecord(deviceId, projectId)).tasks[0].watched).toBe(false);

      const address = outsideTracker.tasksAddress(deviceId, projectId);
      const contentRead = await outsideContent.captureTaskContentRead(address, { revalidate: "full" });
      const { tasks } = await call("tasks.list", { project_id: projectId });
      const observed = tasks.map((row) => outsideContent.observeTaskContent(row, { contentRead, coverage: "full" }));
      expect(await outsideTracker.writeTasksRecord(deviceId, projectId,
        tasksRecord(observed, [], contentRead.readOrder), { contentRead })).toBe(true);
      expect((await outsideTracker.readTasksRecord(deviceId, projectId)).tasks[0].watched).toBe(true);
    }
  } finally {
    firstPage.dispose();
    if (locks) Object.defineProperty(navigator, "locks", locks);
    else delete navigator.locks;
  }
});

it("returns watch cleanup to known zero and requests one covering page read", async () => {
  const mounted = await mountPage();
  const readTaskWatchState = runtime.watch.readTaskWatchState;
  const read = vi.spyOn(runtime.watch, "readTaskWatchState").mockImplementation(readTaskWatchState);
  const before = mounted.call.mock.calls.filter(([method]) => method === "tasks.get").length;
  mounted.button().click();
  await waitForWatchRpc(mounted.call, "tasks.watch");
  response.resolve({});
  await waitForFenceToSettle();
  await waitForCalls(read, () => expect(read.mock.calls.length).toBeGreaterThanOrEqual(2));
  await read.mock.results.at(-1).value;
  expect(await runtime.watch.readTaskWatchState(scope)).toMatchObject({ pendingCount: 0, uncertain: false, eligible: true });
  await waitForCalls(mounted.call, () => expect(mounted.call.mock.calls.filter(([method]) => method === "tasks.get")).toHaveLength(before + 1));
});

it("corrects an empty watch reply from a disposed page with a fresh secret detail read", async () => {
  const mounted = await mountPage();
  mounted.button().click();
  await waitForWatchRpc(mounted.call, "tasks.watch");
  expect((await runtime.tracker.readTaskRecord(deviceId, projectId, taskId)).task.watched).toBe(true);

  page.dispose();
  response.resolve({});
  await waitForFenceToSettle();
  expect(await runtime.watch.readTaskWatchState(scope)).toMatchObject({ pendingCount: 0, eligible: true });
  const settled = (await runtime.tracker.readTaskRecord(deviceId, projectId, taskId)).task;
  expect(settled.watched).toBe(true);
  expect(settled).not.toHaveProperty("__task_watch_intent");

  const detail = deferred();
  lifetime.secretDetail = true;
  const call = vi.fn((method) => method === "tasks.secretDetail" ? detail.promise : Promise.resolve({}));
  const { mountTaskPage } = await import("../src/core/trackerTaskPage.js");
  mounted.host.replaceChildren();
  page = mountTaskPage(mounted.host, { ...scope, taskId, projectKey: `${deviceId}|${projectId}`, callRpc: call,
    catalog: () => ({ providers: [] }), feed: () => ({ items: [], projects: [], workspaces: [] }) });
  try {
    await waitForWatchPaint(mounted.host, true);
    await waitForCalls(call, () => expect(call).toHaveBeenCalledWith("tasks.secretDetail",
      { task_id: taskId, timeline_paged: true, limit: 50 }, expect.any(Object)));
    detail.resolve(taskSecretDetail(mounted.row, []));
    await waitForWatchPaint(mounted.host, false);
    expect((await runtime.tracker.readTaskRecord(deviceId, projectId, taskId)).task.watched).toBe(false);
  } finally {
    detail.resolve(taskSecretDetail(mounted.row, []));
  }
});

it("cleans up a native watch owner after session replacement without publishing its obsolete acknowledgment", async () => {
  const mounted = await mountPage();
  const cache = await import("../src/core/localCache.js");
  const before = (await cache.readCanonicalCached(mounted.address)).value;
  mounted.button().click();
  await waitForWatchRpc(mounted.call, "tasks.watch");
  lifetime.session = "replacement-session";
  response.resolve({ task: { ...mounted.row, watched: true, title: "Obsolete acknowledgment" } });
  await waitForFenceToSettle();
  const after = (await cache.readCanonicalCached(mounted.address)).value;
  expect(after.task).toMatchObject({ title: before.task.title, body: before.task.body, watched: false });
  expect(after.task).not.toHaveProperty("__task_watch_intent");
  expect(after.timeline).toEqual(before.timeline);
  expect(await runtime.watch.readTaskWatchState(scope)).toMatchObject({ pendingCount: 0, uncertain: false, eligible: true });
  expect(mounted.call.mock.calls.filter(([method]) => method === "tasks.watch")).toHaveLength(1);
});

it("does not let a stale native page acknowledgment clear another connection's newer same-task owner", async () => {
  const mounted = await mountPage();
  mounted.button().click();
  await waitForWatchRpc(mounted.call, "tasks.watch");
  vi.resetModules();
  const outside = await import("../src/core/taskWatchAuthority.js");
  const newer = await outside.beginTaskWatchMutation(scope, taskId, { watched: false, metadataOnly: true });
  expect(newer).not.toBeNull();
  expect(await outside.readTaskWatchState(scope)).toMatchObject({ pendingCount: 2 });
  response.resolve({ task: { ...mounted.row, watched: true } });
  await waitForFenceToSettle();
  expect(await outside.readTaskWatchState(scope)).toMatchObject({ pendingCount: 1, uncertain: true, eligible: false });
  expect((await runtime.tracker.readTaskRecord(deviceId, projectId, taskId)).task.watched).toBe(true);
  await outside.settleTaskWatchMutation(newer, { rollback: true });
  expect(await outside.readTaskWatchState(scope)).toMatchObject({ pendingCount: 0 });
});

it("coalesces conditional eligible page control hints and unsubscribes after disposal", async () => {
  const mounted = await mountPage();
  const cache = await import("../src/core/localCache.js");
  // Conditional helper-contract fixture only; no persisted known-zero baseline.
  const read = vi.spyOn(runtime.watch, "readTaskWatchState").mockResolvedValue({ pendingCount: 0,
    watchEpoch: "eligible-epoch", pendingGeneration: "pending-generation", controlGeneration: "control-generation", uncertain: false, eligible: true });
  mounted.call.mockImplementation((method) => method === "tasks.get" ? new Promise(() => {}) : response.promise);
  const address = runtime.watch.taskWatchControlAddress(scope);
  await cache.writeCached(address, { hint: "settled" });
  await waitForCalls(mounted.call, () => expect(mounted.call.mock.calls.filter(([method]) => method === "tasks.get")).toHaveLength(2));
  for (let index = 0; index < 4; index += 1) await cache.writeCached(address, { hint: index });
  expect(mounted.call.mock.calls.filter(([method]) => method === "tasks.get")).toHaveLength(2);
  page.dispose();
  const readsBefore = read.mock.calls.length;
  await cache.writeCached(address, { hint: "after-disposal" });
  expect(read).toHaveBeenCalledTimes(readsBefore);
  expect(mounted.call.mock.calls.filter(([method]) => method === "tasks.get")).toHaveLength(2);
});

it("rejects a page eligibility result queued before disposal", async () => {
  const mounted = await mountPage();
  const cache = await import("../src/core/localCache.js");
  let resolve;
  const read = vi.spyOn(runtime.watch, "readTaskWatchState").mockImplementation(() => new Promise((yes) => { resolve = yes; }));
  await cache.writeCached(runtime.watch.taskWatchControlAddress(scope), { hint: "queued" });
  await waitForCalls(read, () => expect(read).toHaveBeenCalledTimes(1));
  page.dispose();
  resolve({ pendingCount: 0, watchEpoch: "eligible-epoch", controlGeneration: "control-generation", uncertain: false, eligible: true });
  await read.mock.results[0].value;
  expect(mounted.call.mock.calls.filter(([method]) => method === "tasks.get")).toHaveLength(1);
});

async function queuedPageHint(realInvalidation) {
  const mounted = await mountPage(true);
  await mounted.completedReads[0];
  const cache = await import("../src/core/localCache.js");
  let epoch = "first-eligible-epoch";
  const read = vi.spyOn(runtime.watch, "readTaskWatchState").mockImplementation(async () => ({ pendingCount: 0,
    watchEpoch: epoch, pendingGeneration: "pending-generation", controlGeneration: "control-generation", uncertain: false, eligible: true }));
  const active = deferred(), started = deferred();
  mounted.call.mockImplementationOnce(() => {
    started.resolve();
    return active.promise;
  }).mockImplementation(async (method) => method === "tasks.get" ? { task: mounted.row, timeline: [] } : {});
  const address = runtime.watch.taskWatchControlAddress(scope);
  await cache.writeCached(address, { hint: "first" });
  await started.promise;
  expect(mounted.call.mock.calls.filter(([method]) => method === "tasks.get")).toHaveLength(2);
  epoch = "second-eligible-epoch";
  await cache.writeCached(address, { hint: "trailing" });
  await waitForCalls(read, () => expect(read).toHaveBeenCalledTimes(2));
  await read.mock.results[1].value;
  lifetime.session = "replacement-session";
  if (realInvalidation) lifetime.invalidations.at(-1)([{ tasks: { task_ids: [taskId] } }]);
  active.resolve({ task: mounted.row, timeline: [] });
  await mounted.completedReads[1];
  await Promise.all([...mounted.completedReads]);
  return mounted;
}

it("does not turn a retired page control hint into a replacement-session read", async () => {
  const mounted = await queuedPageHint(false);
  expect(mounted.call.mock.calls.filter(([method]) => method === "tasks.get")).toHaveLength(2);
});

it("preserves a real new-session invalidation coalesced with an old page control hint", async () => {
  const mounted = await queuedPageHint(true);
  expect(mounted.call.mock.calls.filter(([method]) => method === "tasks.get")).toHaveLength(3);
});
