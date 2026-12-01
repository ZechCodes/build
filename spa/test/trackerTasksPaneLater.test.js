/** @vitest-environment jsdom */
// The Tasks pane's Later tab (#1228), mounted over a real cache with the
// bridge played by `callRpc`: the project's Later list painted cold, each
// item with its parent and a Promote that lands in the cache before the
// bridge answers and comes back out on a refusal; and an older bridge's pane
// with no Later tab at all.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
const wire = vi.hoisted(() => ({ release: vi.fn(), register: vi.fn(), tasks: { subtasks: true, listSubtasks: true } }));
vi.mock("../src/core/scopedSyncRuntime.js", () => ({
  lazyViewReadsEnabled: () => false,
  scopedSyncOwns: () => false,
  wakeScopedSync: async () => [],
}));
vi.mock("../src/core/scopedSyncRegistry.js", () => ({
  registerScopedSync: (...args) => { wire.register(...args); return wire.release; },
  projectSyncScope: (projectId, filters = {}) => ({ kind: "project_tasks", project_id: projectId, filters }),
  taskSyncScope: (taskId) => ({ kind: "task", task_id: taskId }),
}));
vi.mock("../src/core/changeEvents.js", () => ({
  disarmChangeEvents: () => {},
  bridgeCapabilities: () => ({ changes: { subscriptions: true, kinds: ["tasks"] }, tasks: wire.tasks }),
  watchChanges: () => ({ dispose: () => {} }),
}));
vi.mock("../src/core/deviceContexts.js", async (original) => ({
  ...(await original()),
  contextFor: () => ({ deviceId: "dev-1" }),
  whenGreeted: async (_context, dispatch) => ({ sent: dispatch(() => true), stands: () => true }),
}));
vi.mock("../src/core/notify.js", () => ({ notifyError: () => {} }));
vi.mock("../src/core/deviceReconnect.js", () => ({
  deviceSession: () => null,
  deviceWatch: () => ({ away: () => true, reconnecting: () => true, moved: () => () => {} }),
}));

import { columns, task as wireTask } from "./trackerWireFixture.js";
import { called, painted } from "./waits.js";

const PROJECT_KEY = "dev-1|proj-1";
const task = (over = {}) => wireTask({ project_id: "proj-1", ...over });
const parent = task({ id: "p-1", number: 1, title: "The ask", status: "in_progress" });
const loose = task({ id: "t-4", number: 4, title: "A loose task" });
const childLater = task({ id: "c-3", number: 3, title: "Someday", later: true, links: { parent_task_id: "p-1" } });
const ownLater = task({ id: "t-6", number: 6, title: "An idea", later: true });
const doneLater = task({ id: "t-7", number: 7, title: "Done already", later: true, status: "done" });
const closedLater = task({ id: "t-8", number: 8, title: "Dropped", later: true, state: "closed" });
const laterParams = { project_id: "proj-1", later: true };

let host, pane, cache, trackerCache, ui, mountTasksPane, callRpc;
const flush = async () => {
  for (let i = 0; i < 30; i++) await new Promise((done) => setTimeout(done, 0));
};
const filtersAddress = () => ui.uiAddress({ deviceId: "dev-1", entityId: "proj-1", view: `tasks:${PROJECT_KEY}`, kind: "filters" });
const laterIds = () => [...host.querySelectorAll("[data-later-row]")].map((row) => row.dataset.laterRow);
const laterPress = () => host.querySelector('[data-task-view="later"]');
/** Press Promote on `id` once its row is painted. */
const promote = async (id) => (await painted(() => host.querySelector(`[data-later-promote="${id}"]`), host)).click();
const updateSent = () => called(callRpc, (mock) => mock.mock.calls.some(([method]) => method === "tasks.update"));
const wholeRow = async (id) => (await cache.readCached(trackerCache.tasksAddress("dev-1", "proj-1")))?.value?.tasks.find((one) => one.id === id);
const laterScopes = () => wire.register.mock.calls.filter(([one]) => one.queryParams?.later === true);

async function seed({ support = true, saved = { view: "later" }, scoped = null } = {}) {
  await cache.writeCached(trackerCache.tasksAddress("dev-1", "proj-1"),
    trackerCache.tasksRecord([parent, loose, childLater, ownLater, doneLater, closedLater], columns(), 100));
  if (scoped) {
    await cache.writeCached(trackerCache.tasksQueryAddress("dev-1", "proj-1", laterParams),
      trackerCache.tasksRecord(scoped, columns(), 100));
  }
  if (support) {
    const { rememberSubtaskSupport } = await import("../src/core/taskSubtaskSupport.js");
    await rememberSubtaskSupport("dev-1", { tasks: { subtasks: true, listSubtasks: true } });
  }
  await ui.updateUiState(filtersAddress(), () => saved);
}

async function mount(extra = {}) {
  pane = mountTasksPane(host, {
    projectId: "proj-1", projectName: "Build", deviceId: "dev-1", projectKey: PROJECT_KEY,
    callRpc, catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }),
    feed: () => ({ workspaces: [], items: [] }), defaultView: "list", navigate: vi.fn(), ...extra,
  });
  await flush();
}

beforeEach(async () => {
  vi.resetModules();
  wire.release.mockClear(); wire.register.mockClear();
  wire.tasks = { subtasks: true, listSubtasks: true };
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = '<div id="pane"></div>';
  host = document.querySelector("#pane");
  callRpc = vi.fn(() => new Promise(() => {}));
  cache = await import("../src/core/localCache.js");
  trackerCache = await import("../src/core/trackerCache.js");
  ui = await import("../src/core/localUiState.js");
  ({ mountTasksPane } = await import("../src/core/trackerTasksPane.js"));
});
afterEach(() => pane?.dispose());

describe("the Later tab", () => {
  it("paints the project's open later items cold, newest first, each with its parent", async () => {
    await seed();
    await mount();
    expect(laterPress().hidden).toBe(false);
    expect(laterPress().getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector(".task-filters").hidden).toBe(true);
    expect(laterIds()).toEqual(["t-6", "c-3"]);
    const child = host.querySelector('[data-later-row="c-3"]');
    expect(child.querySelector(".task-later-parent").textContent).toContain("The ask");
    expect(child.querySelector(".task-later-parent").getAttribute("href")).toContain("p-1");
    expect(host.querySelector('[data-later-row="t-6"] .task-later-parent')).toBeNull();
    expect(laterScopes()).toHaveLength(1);
    expect(laterScopes()[0][0].scope).toEqual({ kind: "project_tasks", project_id: "proj-1", filters: { later: true } });
    expect(callRpc).not.toHaveBeenCalledWith("tasks.update", expect.anything());
  });

  it("reads the project's later list once it lands", async () => {
    await seed();
    await mount();
    const landed = task({ id: "t-9", number: 9, title: "From the scope", later: true });
    await cache.writeCached(trackerCache.tasksQueryAddress("dev-1", "proj-1", laterParams),
      trackerCache.tasksRecord([landed, childLater], columns(), 200));
    await painted(() => laterIds().join() === "t-9,c-3", host);
  });

  it("says so when nothing is set aside", async () => {
    await seed({ scoped: [] });
    await mount();
    expect(laterIds()).toEqual([]);
    expect(host.querySelector(".task-later-empty")).not.toBeNull();
  });

  it("promotes an item in the cache before the bridge answers, keeping the other rows", async () => {
    await seed();
    await mount();
    const other = await painted(() => host.querySelector('[data-later-row="c-3"]'), host);
    const sent = updateSent();
    await promote("t-6");
    // The row goes before the call is sent (optimistic): wait for both.
    await Promise.all([sent, painted(() => laterIds().join() === "c-3", host)]);
    expect(host.querySelector('[data-later-row="c-3"]')).toBe(other);
    expect((await wholeRow("t-6")).later).toBe(false);
    expect(callRpc).toHaveBeenCalledWith("tasks.update", { task_id: "t-6", later: false });
  });

  it("puts a refused promotion back and says why", async () => {
    callRpc = vi.fn(async () => { throw new Error("no such task"); });
    await seed();
    await mount();
    await promote("c-3");
    const error = () => host.querySelector("[data-later-error]");
    // The reason is set once the put-back's cache writes settle, and the
    // restored row repaints from the cache watcher: either can land first, so
    // wait for both rather than a count of turns.
    const back = () => error().textContent.includes("no such task") && laterIds().join() === "t-6,c-3";
    await painted(back, host);
    expect(error().hidden).toBe(false);
    expect((await wholeRow("c-3")).later).toBe(true);
  });

  it("keeps the reason through a later repaint", async () => {
    callRpc = vi.fn(async () => { throw new Error("no such task"); });
    await seed();
    await mount();
    await promote("c-3");
    const error = () => host.querySelector("[data-later-error]");
    await painted(() => error().textContent.includes("no such task"), host);
    const landed = task({ id: "t-9", number: 9, title: "From the scope", later: true });
    await cache.writeCached(trackerCache.tasksQueryAddress("dev-1", "proj-1", laterParams),
      trackerCache.tasksRecord([landed, childLater], columns(), 10_000_000_000_000));
    await painted(() => host.querySelector('[data-later-row="t-9"]'), host);
    expect(error().textContent).toContain("no such task");
  });

  it("switches back to the List, giving its scope up", async () => {
    await seed();
    await mount();
    await painted(() => host.querySelector("[data-later-row]"), host);
    const released = called(wire.release);
    host.querySelector('[data-task-view="list"]').click();
    await Promise.all([released,
      painted(() => !host.querySelector("[data-later-row]") && !host.querySelector(".task-filters").hidden, host)]);
  });

  it("is not offered on a workspace's narrowed tab", async () => {
    await seed({ saved: { view: "list" } });
    await mount({ only: () => true, scopeLink: { label: "All project tasks", href: "#" } });
    expect(laterPress().hidden).toBe(true);
  });
});

describe("a bridge without sub-tasks", () => {
  it("offers no Later tab and paints the List for a saved Later view", async () => {
    await seed({ support: false });
    await mount();
    expect(laterPress().hidden).toBe(true);
    expect(host.querySelector("[data-later-row]")).toBeNull();
    expect(host.querySelector('[data-task-view="list"]').getAttribute("aria-pressed")).toBe("true");
    expect(laterScopes()).toHaveLength(0);
  });
});
