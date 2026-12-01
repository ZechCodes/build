/** @vitest-environment jsdom */
// "1 question for you" on a parent's task page (#1229, Sub-tasks Plan
// 3.6.3), painted from the cache alone: the bridge never answers here.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
const durable = vi.hoisted(() => ({ release: vi.fn(), register: vi.fn() }));
vi.mock("../src/core/scopedSyncRegistry.js", () => ({
  registerScopedSync: (...args) => { durable.register(...args); return durable.release; },
  projectSyncScope: (projectId, filters = {}) => ({ kind: "project_tasks", project_id: projectId, filters }),
}));

import { columns, task as wireTask } from "./trackerWireFixture.js";

const task = (over = {}) => wireTask({ project_id: "proj-1", ...over });
const parent = (asks) => task({ id: "p-1", number: 1217, title: "Sub-tasks", subtasks:
  { required: 3, required_done: 1, later_open: 0, reviews_open: 0, asks_open: asks } });
const asking = task({ id: "c-20", number: 1220, title: "Board shows asks", watched: true, links: { parent_task_id: "p-1" } });
const params = { project_id: "proj-1", parent_task_id: "p-1", attention_rule: "asked" };

let host, cache, trackerCache, router, asks, mountTaskSubtaskAsks;
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((done) => setTimeout(done, 0));
};
const slot = () => host.querySelector("[data-task-subtask-asks]");
const links = () => [...host.querySelectorAll("[data-subtask-ask]")].map((link) => [link.textContent, link.getAttribute("href")]);

async function seed({ support = true, children = null } = {}) {
  if (support) {
    const { rememberSubtaskSupport } = await import("../src/core/taskSubtaskSupport.js");
    await rememberSubtaskSupport("dev-1", { tasks: { subtasks: true, listSubtasks: true } });
  }
  if (children) {
    await cache.writeCached(trackerCache.tasksQueryAddress("dev-1", "proj-1", params),
      trackerCache.tasksRecord(children, columns(), 100));
  }
}

async function mount(task) {
  asks = mountTaskSubtaskAsks(host, { deviceId: "dev-1", projectId: "proj-1", taskId: "p-1" });
  await asks.ready;
  asks.sync(task);
  await flush();
}

beforeEach(async () => {
  vi.resetModules();
  durable.register.mockClear();
  durable.release.mockClear();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  cache = await import("../src/core/localCache.js");
  trackerCache = await import("../src/core/trackerCache.js");
  router = await import("../src/core/router.js");
  ({ mountTaskSubtaskAsks } = await import("../src/core/taskSubtaskAsks.js"));
  host = document.createElement("div");
  host.innerHTML = '<aside class="task-rail"><div data-task-subtask-asks hidden></div></aside>';
  document.body.append(host);
});

afterEach(() => {
  asks?.dispose();
  asks = null;
  host.remove();
});

describe("a parent's questions for you", () => {
  it("paints the asking sub-tasks from the cache, each opening that sub-task", async () => {
    await seed({ children: [asking] });
    await mount(parent(1));
    expect(slot().hidden).toBe(false);
    expect(slot().querySelector("h2").textContent).toBe("1 question for you");
    const childRoute = { name: "trackerTask", projectId: "proj-1", deviceId: "dev-1", taskId: "c-20" };
    expect(links()).toEqual([["#1220 Board shows asks", router.hashFromRoute(childRoute)]]);
    expect(router.routeFromHash(links()[0][1])).toMatchObject({ name: "trackerTask", taskId: "c-20", projectId: "proj-1" });
    expect(durable.register).toHaveBeenCalledWith(expect.objectContaining({ deviceId: "dev-1", projectId: "proj-1", queryParams: params }));
  });

  it("says how many are asking before the asking list is cached, then links them when it lands", async () => {
    await seed();
    await mount(parent(2));
    expect(slot().querySelector("h2").textContent).toBe("2 questions for you");
    expect(links()).toEqual([]);
    await seed({ support: false, children: [asking] });
    await flush();
    expect(links().map(([label]) => label)).toEqual(["#1220 Board shows asks"]);
  });

  it("shows nothing and holds no scope while no sub-task is asking", async () => {
    await seed({ children: [asking] });
    await mount(parent(0));
    expect(slot().hidden).toBe(true);
    expect(slot().innerHTML).toBe("");
    expect(durable.register).not.toHaveBeenCalled();
  });

  it("gives the scope up and hides once the question is answered", async () => {
    await seed({ children: [asking] });
    await mount(parent(1));
    asks.sync(parent(0));
    await flush();
    expect(slot().hidden).toBe(true);
    expect(durable.release).toHaveBeenCalledTimes(1);
  });

  it("shows nothing for a bridge that does not list sub-tasks", async () => {
    await seed({ support: false, children: [asking] });
    await mount(parent(1));
    expect(slot().hidden).toBe(true);
    expect(durable.register).not.toHaveBeenCalled();
  });

  it("releases the scoped sync when the page goes away", async () => {
    await seed({ children: [asking] });
    await mount(parent(1));
    expect(durable.register).toHaveBeenCalledTimes(1);
    expect(durable.release).not.toHaveBeenCalled();
    asks.dispose();
    asks = null;
    expect(durable.release).toHaveBeenCalledTimes(1);
  });

  it("fills a slot a reframe stood up again", async () => {
    await seed({ children: [asking] });
    await mount(parent(1));
    host.innerHTML = '<aside class="task-rail"><div data-task-subtask-asks hidden></div></aside>';
    asks.sync(parent(1));
    expect(links().map(([label]) => label)).toEqual(["#1220 Board shows asks"]);
  });
});
