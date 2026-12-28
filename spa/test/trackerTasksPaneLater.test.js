/** @vitest-environment jsdom */
// Queue through the mounted dashboard over a real cache.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
vi.mock("../src/core/scopedSyncRuntime.js", () => ({
  lazyViewReadsEnabled: () => false,
  scopedSyncOwns: () => false,
  wakeScopedSync: async () => [],
}));
vi.mock("../src/core/changeEvents.js", () => ({
  disarmChangeEvents: () => {},
  bridgeCapabilities: () => ({ changes: { subscriptions: true, kinds: ["tasks"] }, tasks: { subtasks: true, listSubtasks: true } }),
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
const all = [parent, loose, childLater, ownLater, doneLater, closedLater];

let host, pane, cache, trackerCache, ui, mountTasksPane, callRpc;
const filtersAddress = () => ui.uiAddress({ deviceId: "dev-1", entityId: "proj-1", view: `tasks:${PROJECT_KEY}`, kind: "filters" });
const laterIds = () => [...host.querySelectorAll("[data-later-row]")].map((row) => row.dataset.laterRow);
const queue = (id) => host.querySelector(`[data-later-queue="${id}"]`);
const backlog = () => host.querySelector('[data-dashboard-section="backlog"]');
const updateSent = () => called(callRpc, (mock) => mock.mock.calls.some(([method]) => method === "tasks.update"));
const wholeRow = async (id) => (await cache.readCached(trackerCache.tasksAddress("dev-1", "proj-1")))?.value?.tasks.find((one) => one.id === id);
const writeTasks = (tasks) => trackerCache.writeTasksRecord("dev-1", "proj-1", trackerCache.tasksRecord(tasks, columns()));

async function mount({ support = true, tasks = all, ...extra } = {}) {
  await writeTasks(tasks);
  if (support) {
    const { rememberSubtaskSupport } = await import("../src/core/taskSubtaskSupport.js");
    await rememberSubtaskSupport("dev-1", { tasks: { subtasks: true, listSubtasks: true } });
  }
  await ui.updateUiState(filtersAddress(), () => ({ dashboardTab: "backlog" }));
  pane = mountTasksPane(host, {
    projectId: "proj-1", projectName: "Build", deviceId: "dev-1", projectKey: PROJECT_KEY,
    callRpc, catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }),
    feed: () => ({ workspaces: [], items: [] }), navigate: vi.fn(), ...extra,
  });
  await painted(() => backlog()?.querySelector('[data-task="t-4"]'), host);
}

beforeEach(async () => {
  vi.resetModules();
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

describe("Later under Backlog", () => {
  it("paints only the task, its optional parent and Queue, in newest-first order", async () => {
    await mount();
    await painted(() => queue("c-3"), host);
    const section = backlog().querySelector(".task-later");
    expect(section.querySelector("h3").textContent).toBe("Later");
    expect(section).toBe(backlog().lastElementChild);
    expect(laterIds()).toEqual(["t-6", "c-3"]);
    expect(backlog().querySelector('[data-task="t-6"]')).toBeNull();
    const child = host.querySelector('[data-later-row="c-3"]');
    expect(child.querySelector(".task-later-link").getAttribute("href")).toContain("c-3");
    expect(child.querySelector(".task-later-parent").getAttribute("href")).toContain("p-1");
    expect(child.textContent.replace(/\s/g, "")).toBe("#3Someday#1TheaskQueue");
    expect(host.querySelector('[data-later-row="t-6"]').textContent.replace(/\s/g, "")).toBe("#6AnideaQueue");
    host.querySelector('[data-dashboard-tab="active"]').click();
    await painted(() => host.querySelector('[data-dashboard-section="active"]'), host);
    expect(host.querySelector(".task-later")).toBeNull();
  });

  it("updates through the whole cached list, retaining focus and hiding an empty section", async () => {
    await mount();
    const button = await painted(() => queue("c-3"), host);
    button.focus();
    await writeTasks([childLater]);
    await painted(() => laterIds().join() === "c-3", host);
    expect(document.activeElement).toBe(button);
    expect(backlog().querySelector(".task-later-parent")).toBeNull();
    await writeTasks([loose, doneLater, closedLater]);
    await painted(() => !host.querySelector(".task-later"), host);
  });

  it("disables Queue and moves a task before the bridge answers, keeping the other rows", async () => {
    await mount();
    const button = await painted(() => queue("t-6"), host);
    const other = queue("c-3");
    const sent = updateSent();
    button.click();
    expect(button.disabled).toBe(true);
    button.click();
    await Promise.all([sent, painted(() => !queue("t-6") && backlog().querySelector('[data-task="t-6"]'), host)]);
    expect(queue("c-3")).toBe(other);
    expect((await wholeRow("t-6")).later).toBe(false);
    expect(callRpc.mock.calls.filter(([method]) => method === "tasks.update")).toEqual([
      ["tasks.update", { task_id: "t-6", later: false }],
    ]);
  });

  it("queues a task from a newer dashboard query before the catalogue has it", async () => {
    const params = { project_id: "proj-1" };
    const query = trackerCache.tasksQueryAddress("dev-1", "proj-1", params);
    await mount({ tasks: [loose] });
    const { nextTaskRead } = await import("../src/core/taskReadOrder.js");
    await cache.writeCached(query, trackerCache.tasksRecord([loose, ownLater], columns(), await nextTaskRead()));
    (await painted(() => queue("t-6"), host)).click();
    await updateSent();
    await painted(() => !queue("t-6") && backlog().querySelector('[data-task="t-6"]'), host);
    expect((await cache.readCached(query)).value.tasks.find((task) => task.id === "t-6").later).toBe(false);
  });

  it("restores the last row and reports a refusal, retaining the reason on repaint", async () => {
    callRpc = vi.fn(async () => { throw new Error("no such task"); });
    await mount({ tasks: [loose, childLater, parent] });
    const childList = trackerCache.tasksQueryAddress("dev-1", "proj-1", { project_id: "proj-1", parent_task_id: parent.id });
    await cache.writeCached(childList, trackerCache.tasksRecord([childLater], columns()));
    (await painted(() => queue("c-3"), host)).click();
    const error = () => host.querySelector("[data-later-error]");
    await painted(() => error()?.textContent.includes("no such task") && queue("c-3"), host);
    expect(queue("c-3").disabled).toBe(false);
    expect(error().hidden).toBe(false);
    expect((await wholeRow("c-3")).later).toBe(true);
    expect((await cache.readCached(childList)).value.tasks[0].later).toBe(true);
    await writeTasks(all);
    await painted(() => queue("t-6"), host);
    expect(error().textContent).toContain("no such task");
  });

  it.each([
    ["a workspace", { only: () => true, scopeLink: { label: "All project tasks", href: "#" } }],
    ["a bridge without sub-tasks", { support: false }],
  ])("is hidden on %s", async (_name, options) => {
    await mount(options);
    expect(host.querySelector(".task-later")).toBeNull();
  });
});
