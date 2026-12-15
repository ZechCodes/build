// #1666: the cold task retry, end to end over the real cache and read path.
// A watched task whose detail no sync has read cannot be marked by the first
// click; that click asks for the detail, and the retry marks exactly what the
// detail proved. Only the wire and the machine's sync mode are stand-ins.
import { beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

const sync = vi.hoisted(() => ({ register: vi.fn(() => () => {}), wake: vi.fn(async () => []) }));
const bridge = vi.hoisted(() => ({ rpc: null }));
vi.mock("../src/core/scopedSyncRuntime.js", () => ({
  scopedSyncOwns: () => false, lazyViewReadsEnabled: () => true, wakeScopedSync: (...args) => sync.wake(...args),
}));
vi.mock("../src/core/scopedSyncRegistry.js", async (original) => ({ ...await original(),
  registerScopedSync: (...args) => sync.register(...args) }));
vi.mock("../src/core/inboxDevices.js", () => {
  const deviceCall = () => (...asked) => bridge.rpc(...asked);
  return { deviceCall, verbCall: deviceCall };
});

const LISTED = "2026-12-15T10:00:00Z";
const comment = (id, at) => ({ type: "comment", id, task_id: "cold", author: { kind: "agent" }, body: "Update", refs: [],
  created_at: at });
const taskRow = (over = {}) => ({ kind: "task", key: "task:dev|project|cold", deviceId: "dev", projectId: "project",
  taskId: "cold", unreadCount: 1, updatedMs: Date.parse(LISTED), lastMessageMs: Date.parse(LISTED), done: false, ...over });
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const asked = (method) => bridge.rpc.mock.calls.filter(([name]) => name === method).map(([, params]) => params);

/** The machine: a timeline that grows, and what it was told was read. */
function machine() {
  const state = { updatedAt: LISTED, timeline: [comment("tc-01A", LISTED)] };
  const detail = () => ({
    task: { id: "cold", project_id: "project", number: 7, title: "Cold task", state: "open", status: "ready", body: "Body",
      attachments: [], watched: true, read_through: null, dismissed_through: null, updated_at: state.updatedAt },
    timeline: [...state.timeline], timeline_read_through: state.timeline.at(-1).id,
  });
  const answers = { "tasks.get": detail, "tasks.read_through": () => ({ ok: true }) };
  bridge.rpc = vi.fn(async (method) => answers[method]());
  return { arrive(id, at) { state.timeline.push(comment(id, at)); state.updatedAt = at; } };
}

let bulk;
beforeEach(async () => {
  vi.resetModules();
  sync.register.mockClear(); sync.wake.mockClear();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  const { createInboxMarkAllRead } = await import("../src/core/inboxMarkAllRead.js");
  bulk = createInboxMarkAllRead();
});

it("marks a cold task on the retry, through what its detail proved and no further", async () => {
  const device = machine();
  const row = taskRow();
  bulk.prepare([row]);
  await settle();
  expect(bridge.rpc, "painting the row reads nothing").not.toHaveBeenCalled();

  expect(await bulk.run([row])).toEqual({ marked: 0, failed: 0, unproven: 1 });
  expect(asked("tasks.get")).toEqual([{ task_id: "cold" }]);
  expect(asked("tasks.read_through")).toEqual([]);

  // A newer event reaches the machine after the detail was read. The list has not said so yet.
  device.arrive("tc-01B", "2026-12-15T10:05:00Z");
  bulk.prepare([row]);
  await settle();
  expect(await bulk.run([row])).toEqual({ marked: 1, failed: 0, unproven: 0 });
  expect(asked("tasks.read_through")).toEqual([{ task_id: "cold", event_id: "tc-01A" }]);
  expect(asked("tasks.get"), "the retry reads nothing more").toHaveLength(1);
  expect(sync.register, "the task was never mounted").not.toHaveBeenCalled();
});

it("does not mark from an older proof once the list has seen the task move", async () => {
  const device = machine();
  await bulk.run([taskRow()]);
  device.arrive("tc-01B", "2026-12-15T10:05:00Z");
  const moved = taskRow({ unreadCount: 2, updatedMs: Date.parse("2026-12-15T10:05:00Z"),
    lastMessageMs: Date.parse("2026-12-15T10:05:00Z") });
  bulk.prepare([moved]);
  await settle();

  expect(await bulk.run([moved])).toEqual({ marked: 0, failed: 0, unproven: 1 });
  expect(asked("tasks.read_through")).toEqual([]);
  expect(await bulk.run([moved])).toEqual({ marked: 1, failed: 0, unproven: 0 });
  expect(asked("tasks.read_through")).toEqual([{ task_id: "cold", event_id: "tc-01B" }]);
});

it("keeps a task unread when its machine cannot answer, and marks it once it can", async () => {
  machine();
  const answer = bridge.rpc.getMockImplementation();
  bridge.rpc.mockRejectedValueOnce(new Error("This machine is not connected."));
  const row = taskRow();
  expect(await bulk.run([row])).toEqual({ marked: 0, failed: 0, unproven: 1 });
  bridge.rpc.mockImplementation(answer);
  expect(await bulk.run([row])).toEqual({ marked: 0, failed: 0, unproven: 1 });
  expect(await bulk.run([row])).toEqual({ marked: 1, failed: 0, unproven: 0 });
  expect(asked("tasks.read_through")).toEqual([{ task_id: "cold", event_id: "tc-01A" }]);
});
