
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
const durable = vi.hoisted(() => ({ owns: false, lazy: false, wake: vi.fn(async () => []), release: vi.fn(), register: vi.fn() }));
vi.mock("../src/core/scopedSyncRuntime.js", () => ({
  scopedSyncOwns: () => durable.owns,
  lazyViewReadsEnabled: () => durable.lazy,
  wakeScopedSync: (...args) => durable.wake(...args),
}));
vi.mock("../src/core/scopedSyncRegistry.js", () => ({
  registerScopedSync: (...args) => { durable.register(...args); return durable.release; },
  projectSyncScope: (projectId, filters = {}) => ({ kind: "project_tasks", project_id: projectId, filters }),
  taskSyncScope: (taskId) => ({ kind: "task", task_id: taskId }),
}));


let createTrackerTaskDetailsFeed, taskRecord, readTaskRecord, writeTaskRecord;

beforeEach(async () => {
  vi.resetModules();
  durable.owns = false; durable.lazy = false; durable.wake.mockClear(); durable.release.mockClear(); durable.register.mockClear();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  ({ createTrackerTaskDetailsFeed } = await import("../src/core/trackerTaskDetailsFeed.js"));
  ({ taskRecord, readTaskRecord, writeTaskRecord } = await import("../src/core/trackerCache.js"));
});

it("keeps cached task details while scoped summaries change without reading unopened timelines", async () => {
  const saved = taskRecord(fullTask("one", "2026-09-01T12:00:00Z"), [{ id: "cached-comment" }]);
  await writeTaskRecord("dev", "project", "one", saved);
  durable.lazy = true;
  const callRpc = vi.fn();
  const feed = createTrackerTaskDetailsFeed({ deviceId: "dev", projectId: "project", callRpc });
  await feed.updateTasks([task("one", "2026-09-02T12:00:00Z"), task("two", "2026-09-02T12:00:00Z")]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(feed.read().get("one")?.timeline).toEqual(saved.timeline);
  expect(callRpc).not.toHaveBeenCalled();
  feed.dispose();
});

it("loads a displayed request's details when the rest of its list uses scoped summaries", async () => {
  durable.lazy = true;
  const request = fullTask("one", "2026-09-02T12:00:00Z");
  const answer = taskRecord(request, [{ id: "tc-01A", type: "comment", body: "Can you check this?" }]);
  const callRpc = vi.fn(async () => answer);
  const feed = createTrackerTaskDetailsFeed({ deviceId: "dev", projectId: "project", callRpc });
  await feed.updateTasks([request, fullTask("two", request.updated_at)]);
  expect(callRpc).not.toHaveBeenCalled();

  feed.setDetailDemand([request.id]);
  await vi.waitFor(() => expect(feed.read().get(request.id)?.timeline).toEqual(answer.timeline));
  expect(callRpc.mock.calls).toEqual([["tasks.get", { task_id: request.id }]]);
  feed.dispose();
});

const task = (id, updated_at) => ({ id, updated_at });
const fullTask = (id, updated_at) => ({ ...task(id, updated_at), project_id: "project", number: 1,
  title: "Saved task", state: "open", status: "ready", body: "Same body", attachments: [],
  watched: false, read_through: null, dismissed_through: null });
const publicTask = ({ __task_content_cache, __task_watch_cache, ...value }) => value;
const expectWatchProof = (value) => {
  expect(value.__task_watch_cache).toMatchObject({
    scope: { deviceId: "dev", projectId: "project" }, taskId: "one", source: "read", uncertain: false,
    lineage: [["watched", true, false], ["watch_started_after", false, undefined]],
  });
  expect(value.__task_watch_cache.observed_read_order).toBeGreaterThan(0);
};
const waitFor = (condition) => vi.waitFor(() => expect(condition()).toBe(true));

describe("tracker task details feed", () => {
  it("takes a current detail from the cache without a wire read", async () => {
    const detail = taskRecord(fullTask("one", "2026-09-01T12:00:00Z"), [{ id: "tc-1" }]);
    const { writeCached } = await import("../src/core/localCache.js");
    const { taskAddress } = await import("../src/core/trackerCache.js");
    // This is a migrated, unmarked legacy record, not a new blind mutation.
    await writeCached(taskAddress("dev", "project", "one"), detail);
    const callRpc = vi.fn();
    const onChange = vi.fn();
    const feed = createTrackerTaskDetailsFeed({ deviceId: "dev", projectId: "project", callRpc, onChange });

    await feed.updateTasks([task("one", "2026-09-01T12:00:00Z")]);

    expect(feed.read().get("one")).toEqual(detail);
    expect(feed.read().get("one").task).not.toHaveProperty("__task_content_cache");
    expect(callRpc).not.toHaveBeenCalled();
    expect(onChange).toHaveBeenCalled();
    feed.dispose();
  });

  it("keeps an older cached detail visible until a refreshed record announces", async () => {
    const old = taskRecord(fullTask("one", "2026-09-01T12:00:00Z"), [{ id: "tc-old" }]);
    const { writeCached } = await import("../src/core/localCache.js");
    const { taskAddress } = await import("../src/core/trackerCache.js");
    await writeCached(taskAddress("dev", "project", "one"), old);
    let answer;
    const callRpc = vi.fn(() => new Promise((resolve) => { answer = resolve; }));
    const feed = createTrackerTaskDetailsFeed({ deviceId: "dev", projectId: "project", callRpc });

    await feed.updateTasks([task("one", "2026-09-02T12:00:00Z")]);
    expect(feed.read().get("one")).toEqual(old);
    await vi.waitFor(() => expect(callRpc).toHaveBeenCalledWith("tasks.get", { task_id: "one" }));

    const fresh = taskRecord(fullTask("one", "2026-09-02T12:00:00Z"), [{ id: "tc-new" }]);
    answer(fresh);
    await waitFor(() => feed.read().get("one")?.timeline?.[0]?.id === "tc-new");
    const saved = await readTaskRecord("dev", "project", "one");
    expect({ ...saved, task: publicTask(saved.task) }).toEqual(fresh);
    expect(feed.read().get("one")).toEqual(saved);
    expect(saved.task.__task_content_cache.body.read_order).toBeGreaterThan(0);
    expectWatchProof(saved.task);
    feed.dispose();
  });

  it("bounds live reads and drops results after disposal", async () => {
    const answers = [];
    const callRpc = vi.fn(() => new Promise((resolve) => { answers.push(resolve); }));
    const feed = createTrackerTaskDetailsFeed({ deviceId: "dev", projectId: "project", callRpc });

    await feed.updateTasks(Array.from({ length: 7 }, (_, index) => task(`task-${index}`, "2026-09-01T12:00:00Z")));
    await vi.waitFor(() => expect(callRpc).toHaveBeenCalledTimes(4));
    answers[0]({ task: task("task-0", "2026-09-01T12:00:00Z"), timeline: [] });
    await waitFor(() => callRpc.mock.calls.length === 5);

    feed.dispose();
    answers[1]({ task: task("task-1", "2026-09-01T12:00:00Z"), timeline: [] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await readTaskRecord("dev", "project", "task-1")).toBeNull();
    expect(callRpc).toHaveBeenCalledTimes(5);
  });

  it("ignores a malformed answer and does not repeat a failed version", async () => {
    const callRpc = vi.fn(async () => ({}));
    const feed = createTrackerTaskDetailsFeed({ deviceId: "dev", projectId: "project", callRpc });
    const listed = [task("one", "2026-09-01T12:00:00Z")];

    await feed.updateTasks(listed);
    await vi.waitFor(() => expect(callRpc).toHaveBeenCalledTimes(1));
    await feed.updateTasks(listed);

    expect(await readTaskRecord("dev", "project", "one")).toBeNull();
    expect(callRpc).toHaveBeenCalledTimes(1);
    feed.dispose();
  });
});

it("keeps a newer detail announcement when a prior list scan completes late", async () => {
  const cache = await import("../src/core/localCache.js");
  const tracker = await import("../src/core/trackerCache.js");
  const address = tracker.taskAddress("dev", "project", "one");
  const row = fullTask("one", "2026-09-01T12:00:00Z");
  const old = taskRecord(row, [{ id: "tc-old" }]);
  const fresh = taskRecord({ ...row, updated_at: "2026-09-02T12:00:00Z" }, [{ id: "tc-new" }]);
  await cache.writeCached(address, old);
  const original = cache.readCachedMany;
  let release, captured;
  const waiting = new Promise((resolve) => { captured = resolve; });
  const hold = new Promise((resolve) => { release = resolve; });
  const scan = vi.spyOn(cache, "readCachedMany").mockImplementation(async (addresses) => {
    const values = await original(addresses);
    captured();
    await hold;
    return values;
  });
  const feed = createTrackerTaskDetailsFeed({ deviceId: "dev", projectId: "project" });
  try {
    const pending = feed.updateTasks([row]);
    await waiting;
    await cache.writeCached(address, fresh);
    await vi.waitFor(() => expect(feed.read().get("one")).toEqual(fresh));
    release();
    await pending;
    expect(feed.read().get("one")).toEqual(fresh);
  } finally {
    release();
    feed.dispose();
    scan.mockRestore();
  }
});

it("fences a pending detail feed read against a same-stamp saved assignment mutation", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(123456);
  const tracker = await import("../src/core/trackerCache.js");
  const waiting = await import("../src/core/taskWaitingOnCache.js");
  const { captureTaskContentRead } = await import("../src/core/taskContentAuthority.js");
  const old = taskRecord(fullTask("one", "2026-09-01T12:00:00Z"), []);
  const contentRead = await captureTaskContentRead(tracker.taskAddress("dev", "project", "one"), { revalidate: "full" });
  await writeTaskRecord("dev", "project", "one", old, { contentRead });
  let resolve;
  const callRpc = vi.fn(() => new Promise((answer) => { resolve = answer; }));
  const feed = createTrackerTaskDetailsFeed({ deviceId: "dev", projectId: "project", callRpc });
  try {
    await feed.updateTasks([task("one", "2026-09-02T12:00:00Z")]);
    await vi.waitFor(() => expect(callRpc).toHaveBeenCalledTimes(1));
    const next = { ...old.task, dependencies: { blocked: true, waiting_on: [{ task_id: "prerequisite" }] }, deferred_assignment: { id: "saved", state: "waiting" } };
    const actionRead = await captureTaskContentRead({ deviceId: "dev", projectId: "project" });
    await waiting.cacheTaskWaitingOnResponse("dev", "project", { task: next }, {
      contentRead: actionRead, issuedRead: actionRead.readOrder,
    });
    const saved = (await readTaskRecord("dev", "project", "one")).task;
    expect(publicTask(saved)).toEqual(next);
    expectWatchProof(saved);
    const admission = vi.spyOn(tracker, "writeTaskRecord");
    resolve(old);
    await vi.waitFor(() => expect(admission).toHaveBeenCalled());
    expect(await admission.mock.results[0].value).toBe(false);
    const retained = (await readTaskRecord("dev", "project", "one")).task;
    expect(publicTask(retained)).toEqual(next);
    expectWatchProof(retained);
    expect(retained.__task_watch_cache).toEqual(saved.__task_watch_cache);
  } finally {
    feed.dispose();
    clock.mockRestore();
  }
});

it("durable ownership prevents a second detail writer in the task feed", async () => {
  durable.owns = true;
  const callRpc = vi.fn(async () => ({ task: task("one", "2026-09-02T12:00:00Z"), timeline: [] }));
  const feed = createTrackerTaskDetailsFeed({ deviceId: "dev", projectId: "project", callRpc });
  await feed.updateTasks([task("one", "2026-09-02T12:00:00Z")]);
  await vi.waitFor(() => expect(durable.wake).toHaveBeenCalled());
  expect(callRpc).not.toHaveBeenCalled();
  feed.dispose();
});
