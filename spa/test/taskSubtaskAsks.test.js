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

import { columns, comment, task as wireTask } from "./trackerWireFixture.js";

const task = (over = {}) => wireTask({ project_id: "proj-1", ...over });
const parent = (asks) => task({ id: "p-1", number: 1217, title: "Sub-tasks", subtasks:
  { required: 3, required_done: 1, later_open: 0, reviews_open: 0, asks_open: asks } });
const asking = task({ id: "c-20", number: 1220, title: "Board shows asks", watched: true,
  assignee: { kind: "user" }, links: { parent_task_id: "p-1" } });
const params = { project_id: "proj-1", parent_task_id: "p-1", attention_rule: "asked" };

let host, cache, trackerCache, router, section, mountTaskSubtasks;
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((done) => setTimeout(done, 0));
};
const slot = () => host.querySelector("[data-subtask-strip-asks]");
const notice = () => host.querySelector("[data-subtasks-more]");
const askScopes = () => durable.register.mock.calls.filter(([scope]) => scope.queryParams.attention_rule === "asked");
const askLinks = () => [...host.querySelectorAll("a[data-subtask-ask]")];
const links = () => askLinks().map((link) => [
  link.querySelector(".subtask-ask-title").textContent, link.getAttribute("href"),
]);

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
  section = mountTaskSubtasks(host, { deviceId: "dev-1", projectId: "proj-1", taskId: "p-1" });
  await section.ready;
  section.update(task);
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
  ({ mountTaskSubtasks } = await import("../src/core/taskSubtasksPage.js"));
  host = document.createElement("div");
  document.body.append(host);
});

afterEach(() => {
  section?.dispose();
  section = null;
  host.remove();
});

describe("a parent's questions for you", () => {
  it("paints the asking sub-tasks from the cache, each opening that sub-task", async () => {
    await seed({ children: [asking] });
    await mount(parent(1));
    expect(slot().hidden).toBe(false);
    expect(notice().hidden).toBe(true);
    const childRoute = { name: "trackerTask", projectId: "proj-1", deviceId: "dev-1", taskId: "c-20" };
    expect(links()).toEqual([["Board shows asks", router.hashFromRoute(childRoute)]]);
    expect(askLinks()[0].querySelector(".subtask-ask-number").textContent).toBe("#1220");
    expect(askLinks()[0].querySelector(".subtask-ask-reason").textContent).toBe("Assigned to you");
    expect(router.routeFromHash(links()[0][1])).toMatchObject({ name: "trackerTask", taskId: "c-20", projectId: "proj-1" });
    expect(durable.register).toHaveBeenCalledWith(expect.objectContaining({ deviceId: "dev-1", projectId: "proj-1", queryParams: params }));
  });

  it("waits for cached active children before showing their questions", async () => {
    await seed();
    await mount(parent(2));
    expect(notice().hidden).toBe(true);
    expect(slot().hidden).toBe(true);
    expect(links()).toEqual([]);
    await seed({ support: false, children: [asking] });
    await flush();
    expect(links().map(([label]) => label)).toEqual(["Board shows asks"]);
  });

  it("updates a summary-only mention with the latest unread ask as the detail enters the cache", async () => {
    const child = { ...asking, assignee: null, unread_count: 3, unread_mentions: 1, read_through: "tc-01A" };
    const mention = (id, body) => comment({ id, body, task_id: child.id,
      author: { kind: "agent", agent_id: "worker" }, mentions_user: true });
    await seed({ children: [child] });
    await mount(parent(1));
    const reason = () => askLinks()[0].querySelector(".subtask-ask-reason");
    expect(reason().textContent).toBe("Mentioned you");
    await trackerCache.writeTaskRecord("dev-1", "proj-1", child.id, { task: child, timeline: [
      mention("tc-01A", "Already read"),
      mention("tc-01B", "\nConfirm <draft> & sign off?\nSecond line"),
      { ...mention("tc-01C", "Routine update"), mentions_user: false },
    ] });
    await vi.waitFor(() => expect(reason().textContent).toBe("Mentioned you · Confirm <draft> & sign off?"));
    expect(reason().children).toHaveLength(0);
  });

  it("drops a finished child before the older parent ask count changes", async () => {
    await seed({ children: [asking] });
    await mount(parent(1));
    expect(links()).toHaveLength(1);
    await cache.writeCached(trackerCache.tasksAddress("dev-1", "proj-1"),
      trackerCache.tasksRecord([{ ...asking, status: "closed", has_pending_asks: true }], columns(), 200));
    await vi.waitFor(() => expect(links()).toHaveLength(0));
    expect(notice().hidden).toBe(true);
  });

  it("shows nothing and holds no scope while no sub-task is asking", async () => {
    await seed({ children: [asking] });
    await mount(parent(0));
    expect(slot().hidden).toBe(true);
    expect(slot().innerHTML).toBe("");
    expect(askScopes()).toHaveLength(0);
  });

  it("gives the scope up and hides once the question is answered", async () => {
    await seed({ children: [asking] });
    await mount(parent(1));
    section.update(parent(0));
    await flush();
    expect(slot().hidden).toBe(true);
    expect(durable.release).toHaveBeenCalledTimes(1);
  });

  it("shows nothing for a bridge that does not list sub-tasks", async () => {
    await seed({ support: false, children: [asking] });
    await mount(parent(1));
    expect(slot().hidden).toBe(true);
    expect(askScopes()).toHaveLength(0);
  });

  it("releases the scoped sync when the page goes away", async () => {
    await seed({ children: [asking] });
    await mount(parent(1));
    expect(askScopes()).toHaveLength(1);
    expect(durable.release).not.toHaveBeenCalled();
    section.dispose();
    section = null;
    expect(durable.release).toHaveBeenCalledTimes(2);
  });

  it("keeps a focused ask link across parent repaints", async () => {
    await seed({ children: [asking] });
    await mount(parent(1));
    const link = askLinks()[0];
    link.focus();
    section.update(parent(1));
    expect(askLinks()[0]).toBe(link);
    expect(document.activeElement).toBe(link);
  });
});
