// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { columns, task } from "./trackerWireFixture.js";

vi.mock("../src/core/changeEvents.js", () => ({
  bridgeCapabilities: () => ({ changes: { subscriptions: true, kinds: ["tasks"] }, tasks: {} }),
  watchChanges: () => ({ dispose() {} }),
}));
vi.mock("../src/core/deviceReconnect.js", () => ({
  deviceSession: () => currentSession,
  deviceWatch: () => ({ away: () => false, reconnecting: () => false, moved: () => () => {} }),
}));
vi.mock("../src/core/notify.js", () => ({ notifyError: () => {} }));
let composerOptions;
vi.mock("../src/core/taskComposer.js", () => ({ openTaskComposer: (_host, options) => {
  composerOptions = options; return { isOpen: () => true, close() {} };
} }));

const DEVICE = "pane-content", PROJECT = "proj-1";
const stamp = "2026-10-29T12:00:00.000900Z";
const gate = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const row = (id, number) => task({ id, project_id: PROJECT, number, title: id, status: "ready", updated_at: stamp });
let tracker, reads, content, pane, host, rpc, list, currentSession;

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory(); globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = '<div id="tasks"></div>';
  host = document.querySelector("#tasks"); composerOptions = null;
  currentSession = {};
  tracker = await import("../src/core/trackerCache.js");
  reads = await import("../src/core/taskReadOrder.js");
  content = await import("../src/core/taskContentAuthority.js");
  list = gate();
  rpc = vi.fn((method) => method === "tasks.list" ? list.promise : new Promise(() => {}));
});
afterEach(() => { pane?.dispose(); vi.restoreAllMocks(); });

async function mount() {
  const { mountTasksPane } = await import("../src/core/trackerTasksPane.js");
  pane = mountTasksPane(host, { deviceId: DEVICE, projectId: PROJECT, projectName: "Build", projectKey: `${DEVICE}|${PROJECT}`,
    callRpc: rpc, catalog: () => ({ providers: [] }), feed: () => ({ items: [], workspaces: [] }) });
  await vi.waitFor(() => expect(rpc.mock.calls.filter(([method]) => method === "tasks.list")).toHaveLength(1));
}
const cachedRows = async () => (await tracker.readTasksRecord(DEVICE, PROJECT)).tasks;
const cachedRow = async (id) => (await cachedRows()).find((candidate) => candidate.id === id);
const queryRow = async (id) => {
  const params = rpc.mock.calls.find(([method]) => method === "tasks.list")[1];
  return (await tracker.readTasksQueryRecord(DEVICE, PROJECT, params))?.tasks.find((candidate) => candidate.id === id);
};
async function seed() {
  const contentRead = await content.captureTaskContentRead(tracker.tasksAddress(DEVICE, PROJECT), { revalidate: "full" });
  const rows = [row("moved", 2), row("untouched", 1)].map((task) =>
    content.observeTaskContent(task, { contentRead, coverage: "full" }));
  await tracker.writeTasksRecord(DEVICE, PROJECT, tracker.tasksRecord(rows, columns(), contentRead.readOrder));
  const stored = await cachedRows();
  for (const task of stored) {
    expect(task.__task_content_cache?.header).toEqual({ read_order: contentRead.readOrder, updated_at: stamp });
    expect(task.__task_content_cache?.body).toEqual(task.__task_content_cache.header);
  }
  return stored;
}
it("annotates actual pane whole-list wire rows with the pre-dispatch clock", async () => {
  await tracker.writeTasksRecord(DEVICE, PROJECT, tracker.tasksRecord([], columns()));
  await mount(); const boundary = await reads.nextTaskRead();
  const incoming = row("wire", 3);
  list.resolve({ tasks: [incoming] });
  const params = rpc.mock.calls.find(([method]) => method === "tasks.list")[1];
  await vi.waitFor(async () => {
    const result = await tracker.readTasksQueryRecord(DEVICE, PROJECT, params);
    expect(result?.tasks[0]?.__task_content_cache?.header).toEqual({ read_order: result.read_order, updated_at: stamp });
    expect(result.tasks[0].__task_content_cache.body).toEqual(result.tasks[0].__task_content_cache.header);
    expect(result.read_order).toBeLessThan(boundary);
  });
});

it("captures both whole-list replica baselines before one unnarrowed pane RPC", async () => {
  await tracker.writeTasksRecord(DEVICE, PROJECT, tracker.tasksRecord([], columns()));
  await mount(); const boundary = await reads.nextTaskRead();
  list.resolve({ tasks: [row("wire", 3)] });
  await vi.waitFor(async () => {
    for (const task of [await cachedRow("wire"), await queryRow("wire")]) {
      expect(task?.__task_content_cache?.header?.read_order).toBeGreaterThan(0);
      expect(task.__task_content_cache.header.read_order).toBeLessThan(boundary);
      expect(task.__task_content_cache.body).toEqual(task.__task_content_cache.header);
    }
  });
  expect(rpc.mock.calls.filter(([method]) => method === "tasks.list")).toHaveLength(1);
});

it("rejects a whole-list publication when its captured session changes before the cache transaction", async () => {
  await tracker.writeTasksRecord(DEVICE, PROJECT, tracker.tasksRecord([], columns()));
  const entered = gate(), publication = gate(), finished = gate();
  const publish = tracker.writeTaskListRecords;
  vi.spyOn(tracker, "writeTaskListRecords").mockImplementation(async (...args) => {
    entered.resolve(); await publication.promise;
    const result = await publish(...args); finished.resolve(); return result;
  });
  await mount(); list.resolve({ tasks: [row("wire", 3)] });
  await entered.promise; currentSession = {}; publication.resolve(); await finished.promise;
  const params = rpc.mock.calls.find(([method]) => method === "tasks.list")[1];
  expect(await tracker.readTasksQueryRecord(DEVICE, PROJECT, params)).toBeNull();
  expect(await cachedRows()).toEqual([]);
});

it("keeps copied rows provenance when a new task is cached without inventing observation authority at receipt", async () => {
  const before = await seed(); await mount();
  host.querySelector("[data-task-new]").click();
  composerOptions.onFiled({ task: row("new", 3) }, {});
  await vi.waitFor(async () => expect((await cachedRows()).map(({ id }) => id)).toContain("new"));
  const created = await cachedRow("new");
  expect(created.__task_content_cache?.header).toBeUndefined();
  expect(created.__task_content_cache?.body).toBeUndefined();
  const uncertainty = content.taskFullRefreshKey(created);
  expect(uncertainty).toEqual(expect.any(String));
  expect(content.taskFullRefreshKey(await cachedRow("new"))).toBe(uncertainty);
  expect((await cachedRow("moved")).__task_content_cache).toEqual(before[0].__task_content_cache);
  expect((await cachedRow("untouched")).__task_content_cache).toEqual(before[1].__task_content_cache);
  expect((await queryRow("untouched")).__task_content_cache).toEqual(before[1].__task_content_cache);
});
