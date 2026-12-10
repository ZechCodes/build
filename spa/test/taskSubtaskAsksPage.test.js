/** @vitest-environment jsdom */
// #1229: a parent's task page shows its asking sub-tasks in the rail, cold
// from the cache before `tasks.get` answers, and a review page does too.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { columns, task as wireTask } from "./trackerWireFixture.js";

vi.mock("../src/core/changeEvents.js", () => ({
  onBridgeGreeted: () => () => {},
  bridgeCapabilities: () => ({ changes: { subscriptions: true, kinds: ["tasks"] }, tasks: {} }),
  watchChanges: () => ({ dispose: () => {} }),
}));
vi.mock("../src/core/deviceReconnect.js", () => ({
  deviceSession: () => null,
  deviceWatch: () => ({ away: () => false, reconnecting: () => false, moved: () => () => {} }),
}));

const task = (over = {}) => wireTask({ project_id: "proj-1", ...over });
const parent = task({ id: "p-1", number: 1217, title: "Sub-tasks", status: "in_progress",
  subtasks: { required: 2, required_done: 0, later_open: 0, reviews_open: 0, asks_open: 1 } });
const asking = task({ id: "c-20", number: 1220, title: "Board shows asks",
  assignee: { kind: "user" }, links: { parent_task_id: "p-1" } });
const params = { project_id: "proj-1", parent_task_id: "p-1", attention_rule: "asked" };

let host, page;

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = '<div id="pane"></div>';
  host = document.querySelector("#pane");
  const cache = await import("../src/core/localCache.js");
  const trackerCache = await import("../src/core/trackerCache.js");
  await trackerCache.writeTasksRecord("dev-1", "proj-1", trackerCache.tasksRecord([parent, asking], columns()));
  for (const detail of [parent, asking]) await trackerCache.writeTaskRecord("dev-1", "proj-1", detail.id, { task: detail, timeline: [] });
  await cache.writeCached(trackerCache.tasksQueryAddress("dev-1", "proj-1", params), trackerCache.tasksRecord([asking], columns(), 100));
  const { rememberSubtaskSupport } = await import("../src/core/taskSubtaskSupport.js");
  await rememberSubtaskSupport("dev-1", { tasks: { subtasks: true, listSubtasks: true } });
});

afterEach(() => page?.dispose());

async function mount(taskId) {
  const { mountTaskPage } = await import("../src/core/trackerTaskPage.js");
  page = mountTaskPage(host, {
    deviceId: "dev-1", projectId: "proj-1", projectKey: "dev-1|proj-1", taskId,
    callRpc: () => new Promise(() => {}),
    catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }),
    feed: () => ({ items: [], workspaces: [] }), navigate: () => {},
  });
}

it("links the asking sub-task from the parent's rail before any read answers", async () => {
  await mount("p-1");
  await vi.waitFor(() => expect(host.querySelector("[data-task-subtask-asks] [data-subtask-ask]")).not.toBeNull());
  const section = host.querySelector("[data-task-subtask-asks]");
  expect(section.hidden).toBe(false);
  expect(section.querySelector("h2").textContent).toBe("1 question for you");
  const link = section.querySelector("[data-subtask-ask]");
  expect(link.querySelector(".subtask-ask-number").textContent).toBe("#1220");
  expect(link.querySelector(".subtask-ask-title").textContent).toBe("Board shows asks");
  expect(link.querySelector(".subtask-ask-reason").textContent).toBe("Assigned to you");
  expect(link.getAttribute("href")).toContain("c-20");
});

it("leaves a task with no asking sub-task's rail as it was", async () => {
  await mount("c-20");
  await vi.waitFor(() => expect(host.querySelector(".task-page-title")?.textContent).toBe("Board shows asks"));
  expect(host.querySelector("[data-task-subtask-asks]").hidden).toBe(true);
  expect(host.querySelector("[data-subtask-ask]")).toBeNull();
});
