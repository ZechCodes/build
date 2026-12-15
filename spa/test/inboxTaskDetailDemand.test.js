// #1666: a task Mark all read could not prove is read once, when the reader
// asks, and an open task's own sync is never read beside.
import { beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

const sync = vi.hoisted(() => ({ owns: false, wake: vi.fn(async () => []), register: vi.fn(() => () => {}) }));
const wire = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("../src/core/scopedSyncRuntime.js", () => ({
  scopedSyncOwns: () => sync.owns, lazyViewReadsEnabled: () => true, wakeScopedSync: (...args) => sync.wake(...args),
}));
vi.mock("../src/core/scopedSyncRegistry.js", () => ({
  registerScopedSync: (...args) => sync.register(...args),
  taskSyncScope: (taskId) => ({ kind: "task", task_id: taskId }),
}));
vi.mock("../src/core/inboxDevices.js", () => ({ deviceCall: () => (...asked) => wire.rpc(...asked) }));

const row = (taskId) => ({ kind: "task", key: `task:${taskId}`, deviceId: "dev", projectId: "project", taskId });
const answerFor = (taskId, through) => ({
  task: { id: taskId, project_id: "project", number: 1, title: "Cold task", state: "open", status: "ready", body: "Body",
    attachments: [], watched: true, read_through: null, dismissed_through: null, updated_at: "2026-12-15T10:00:00Z" },
  timeline: [{ type: "comment", id: through, task_id: taskId, author: { kind: "agent" }, body: "Done", refs: [],
    created_at: "2026-12-15T10:00:00Z" }],
  timeline_read_through: through,
});

let createInboxTaskDetailDemand, readTaskRecord;
beforeEach(async () => {
  vi.resetModules();
  sync.owns = false; sync.wake.mockClear(); sync.register.mockClear(); wire.rpc.mockReset();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  ({ createInboxTaskDetailDemand } = await import("../src/core/inboxTaskDetailDemand.js"));
  ({ readTaskRecord } = await import("../src/core/trackerCache.js"));
});

it("reads a cold task's detail into the cache without mounting it", async () => {
  wire.rpc.mockImplementation(async (method, params) => answerFor(params.task_id, "tc-01A"));
  await createInboxTaskDetailDemand().refresh(row("one"));
  expect(wire.rpc.mock.calls).toEqual([["tasks.get", { task_id: "one" }]]);
  expect((await readTaskRecord("dev", "project", "one")).timeline_read_through).toBe("tc-01A");
  expect(sync.register).not.toHaveBeenCalled();
});

it("never stores a matching task id from another project under the requested address", async () => {
  const other = answerFor("one", "tc-01A");
  other.task.project_id = "elsewhere";
  wire.rpc.mockResolvedValue(other);
  await createInboxTaskDetailDemand().refresh(row("one"));
  expect(await readTaskRecord("dev", "project", "one")).toBeFalsy();
});

it("wakes an open task's own sync and reads nothing beside it", async () => {
  sync.owns = true;
  await createInboxTaskDetailDemand().refresh(row("one"));
  expect(wire.rpc).not.toHaveBeenCalled();
  const [deviceId, named] = sync.wake.mock.calls[0];
  expect(deviceId).toBe("dev");
  expect([{ kind: "task", task_id: "one" }, { kind: "task", task_id: "two" }, { kind: "device" }].map(named))
    .toEqual([true, false, false]);
  expect(await readTaskRecord("dev", "project", "one")).toBeFalsy();
});

it("drops an answer that lands after the task's own sync took the record", async () => {
  let answer;
  wire.rpc.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
  const reading = createInboxTaskDetailDemand().refresh(row("one"));
  await vi.waitFor(() => expect(wire.rpc).toHaveBeenCalledOnce());
  sync.owns = true;
  answer(answerFor("one", "tc-01A"));
  await reading;
  expect(await readTaskRecord("dev", "project", "one")).toBeFalsy();
});

it("asks for four details at a time and once for a task asked twice", async () => {
  const waiting = [];
  wire.rpc.mockImplementation((method, params) => new Promise((resolve) => {
    waiting.push(() => resolve(answerFor(params.task_id, "tc-01A")));
  }));
  const demand = createInboxTaskDetailDemand();
  const reads = ["a", "b", "c", "d", "e", "a"].map((id) => demand.refresh(row(id)));
  await vi.waitFor(() => expect(wire.rpc).toHaveBeenCalledTimes(4));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(wire.rpc).toHaveBeenCalledTimes(4);
  waiting.shift()();
  await vi.waitFor(() => expect(wire.rpc).toHaveBeenCalledTimes(5));
  waiting.forEach((release) => release());
  await Promise.all(reads);
  expect(wire.rpc.mock.calls.map(([, params]) => params.task_id).sort()).toEqual(["a", "b", "c", "d", "e"]);
});

it("reports a refused read to its asker and reads again on the next ask", async () => {
  wire.rpc.mockRejectedValueOnce(new Error("This machine is not connected."));
  const demand = createInboxTaskDetailDemand();
  await expect(demand.refresh(row("one"))).rejects.toThrow("not connected");
  wire.rpc.mockImplementation(async (method, params) => answerFor(params.task_id, "tc-01B"));
  await demand.refresh(row("one"));
  expect((await readTaskRecord("dev", "project", "one")).timeline_read_through).toBe("tc-01B");
});
