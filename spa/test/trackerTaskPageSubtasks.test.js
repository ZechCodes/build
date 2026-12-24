/** @vitest-environment jsdom */
// A task page with sub-tasks (#1228), painted from the cache alone: the bridge
// never answers in this file. The section and the breadcrumb on a bridge
// that has sub-tasks; today's page, unchanged, on one that does not.

import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

const durable = vi.hoisted(() => ({ release: vi.fn(), register: vi.fn() }));
vi.mock("../src/core/scopedSyncRuntime.js", () => ({
  lazyViewReadsEnabled: () => false,
  scopedSyncOwns: () => false,
  wakeScopedSync: async () => [],
}));
vi.mock("../src/core/scopedSyncRegistry.js", () => ({
  registerScopedSync: (...args) => { durable.register(...args); return durable.release; },
  projectSyncScope: (projectId, filters = {}) => ({ kind: "project_tasks", project_id: projectId, filters }),
  taskSyncScope: (taskId) => ({ kind: "task", task_id: taskId }),
}));
vi.mock("../src/core/changeEvents.js", () => ({
  onBridgeGreeted: () => () => {},
  bridgeCapabilities: () => ({ changes: { subscriptions: true, kinds: ["tasks"] }, tasks: {} }),
  watchChanges: () => ({ dispose: () => {} }),
}));
vi.mock("../src/core/notify.js", () => ({ notifyError: () => {} }));
vi.mock("../src/core/deviceReconnect.js", () => ({
  deviceSession: () => null,
  deviceWatch: () => ({ away: () => true, reconnecting: () => true, moved: () => () => {} }),
}));

import { columns, event, task as wireTask } from "./trackerWireFixture.js";

const PROJECT_KEY = "dev-1|proj-1";
const task = (over = {}) => wireTask({ project_id: "proj-1", ...over });
const parentDigest = { id: "p-1", number: 1, title: "The ask", status: "in_progress" };
const detail = task({ id: "task-1", number: 12, title: "The page", status: "in_progress",
  subtasks: { required: 1, required_done: 0, later_open: 1, reviews_open: 0, asks_open: 0 },
  parent: parentDigest, links: { parent_task_id: "p-1" } });
const required = task({ id: "c-2", number: 13, title: "A step", links: { parent_task_id: "task-1" } });
const later = task({ id: "c-3", number: 14, title: "Someday", later: true, links: { parent_task_id: "task-1" } });
const TIMELINE = [
  event({ id: "te-1", kind: "placed", at: "2026-11-30T10:00:00Z", payload: { parent_task_id: "p-1" } }),
  event({ id: "te-2", kind: "subtask_added", at: "2026-11-30T10:01:00Z", payload: { task_id: "c-3", number: 14, later: true } }),
];

let host, page, cache, trackerCache, mountTaskPage;
const flush = async () => {
  for (let i = 0; i < 30; i++) await new Promise((done) => setTimeout(done, 0));
};

async function seed({ support, taskDetail = detail, children = [required, later], timeline = TIMELINE }) {
  await trackerCache.writeTasksRecord("dev-1", "proj-1", trackerCache.tasksRecord([taskDetail, ...children], columns(), 100));
  await cache.writeCached(trackerCache.taskAddress("dev-1", "proj-1", "task-1"), { task: taskDetail, timeline });
  const { rememberSubtaskSupport } = await import("../src/core/taskSubtaskSupport.js");
  await rememberSubtaskSupport("dev-1", { tasks: support ? { subtasks: true, listSubtasks: true } : {} });
}

async function mount() {
  page = mountTaskPage(host, {
    projectId: "proj-1", deviceId: "dev-1", projectKey: PROJECT_KEY, taskId: "task-1",
    callRpc: vi.fn(() => new Promise(() => {})),
    catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }),
    feed: () => ({ workspaces: [], items: [] }), navigate: vi.fn(),
  });
  await flush();
}

beforeEach(async () => {
  vi.resetModules();
  durable.release.mockClear(); durable.register.mockClear();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = '<div id="pane"></div>';
  host = document.querySelector("#pane");
  host.scrollTo = vi.fn();
  cache = await import("../src/core/localCache.js");
  trackerCache = await import("../src/core/trackerCache.js");
  ({ mountTaskPage } = await import("../src/core/trackerTaskPage.js"));
});
afterEach(() => page?.dispose());

describe("a bridge with sub-tasks", () => {
  it("paints the section and the breadcrumb cold, from the cached detail", async () => {
    await seed({ support: true });
    await mount();
    const section = host.querySelector("[data-task-subtasks]");
    expect(section.hidden).toBe(false);
    section.querySelector("[data-subtasks-show]").click();
    const sheet = document.querySelector(".task-subtasks-sheet");
    expect([...sheet.querySelectorAll("[data-subtask-row]")].map((row) => row.dataset.subtaskRow)).toEqual(["c-2"]);
    sheet.querySelector('[data-subtasks-filter="later"]').click();
    expect([...sheet.querySelectorAll("[data-subtask-row]")].map((row) => row.dataset.subtaskRow)).toEqual(["c-3"]);
    expect(section.querySelector(".task-progress-count").textContent).toBe("0/1");
    expect(host.querySelector(".task-page-breadcrumb a").textContent).toContain("The ask");
    const main = [...host.querySelector(".task-page-main").children];
    expect(main.indexOf(section)).toBeLessThan(main.indexOf(host.querySelector(".task-timeline")));
  });

  it("shows linked reviews in the header with no child sub-tasks", async () => {
    const taskDetail = {
      ...detail,
      subtasks: { required: 0, later_open: 0, reviews_open: 1 },
      linked_reviews: [{ task_id: "r-45", number: 45, status: "open" }],
    };
    await seed({ support: true, taskDetail, children: [], timeline: [] });
    const { rememberReviewSupport } = await import("../src/core/taskReviewSupport.js");
    await rememberReviewSupport("dev-1", { reviews: { forTask: true } });
    await mount();

    expect(host.querySelector("[data-subtasks-strip]").hidden).toBe(true);
    expect(document.querySelector(".task-subtasks-sheet")).toBeNull();
    const link = host.querySelector("[data-task-head-work] [data-work-task-review]");
    expect(link?.textContent).toBe("Review #45 · Open");
    expect(link.getAttribute("href")).toBe("#/device/dev-1/project/proj-1/tasks/r-45");
  });

  it("says what happened on the timeline, linking the tasks it names", async () => {
    await seed({ support: true });
    await mount();
    const texts = [...host.querySelectorAll(".task-event-text")].map((row) => row.textContent.replace(/\s+/g, " "));
    expect(texts.join(" | ")).toContain("made this a sub-task of #1");
    expect(texts.join(" | ")).toContain("#14 added as subtask for later");
    expect([...host.querySelectorAll("a.task-event-task")].map((link) => link.textContent)).toEqual(["#1", "#14"]);
  });

  it("grows one additions row in place as the cache takes another", async () => {
    const added = (number) => event({ id: `te-${number}`, kind: "subtask_added", at: `2026-11-30T10:01:0${number}Z`,
      actor: { kind: "build" }, payload: { task_id: `c-${number}`, number, later: false } });
    await seed({ support: true, timeline: [added(1), added(2)] });
    await mount();
    const row = host.querySelector(".task-event");
    expect(row.textContent).toContain("#1 and #2 added as subtasks");
    await cache.writeCached(trackerCache.taskAddress("dev-1", "proj-1", "task-1"), { task: detail, timeline: [added(1), added(2), added(3)] });
    await flush();
    expect(host.querySelectorAll(".task-event")).toHaveLength(1);
    expect(host.querySelector(".task-event").dataset).toMatchObject({ key: "te-1", rowKeys: "te-1 te-2 te-3" });
    expect([...host.querySelectorAll("a.task-event-task")].map((link) => link.getAttribute("href"))).toEqual(
      ["c-1", "c-2", "c-3"].map((id) => `#/device/dev-1/project/proj-1/tasks/${id}`));
  });

  it("keeps the comment box and its draft through a placement", async () => {
    await seed({ support: true });
    await mount();
    const box = host.querySelector("textarea");
    box.value = "half a thought";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    box.focus();
    await trackerCache.writeTasksRecord("dev-1", "proj-1",
      trackerCache.tasksRecord([detail, { ...required, later: true }, later], columns(), 200));
    await flush();
    expect(host.querySelector("textarea")).toBe(box);
    expect(document.activeElement).toBe(box);
    host.querySelector("[data-subtasks-show]").click();
    const sheet = document.querySelector(".task-subtasks-sheet");
    sheet.querySelector('[data-subtasks-filter="later"]').click();
    expect(sheet.querySelectorAll("[data-subtask-row]")).toHaveLength(2);
    expect(box.value).toBe("half a thought");
  });
});

describe("a bridge without sub-tasks", () => {
  it("draws today's page: no section, no breadcrumb", async () => {
    await seed({ support: false });
    await mount();
    expect(host.querySelector(".task-page-title").textContent).toBe("The page");
    expect(host.querySelector("[data-task-subtasks]")).toBeNull();
    expect(host.querySelector(".task-page-breadcrumb")).toBeNull();
    expect(host.querySelector("[data-subtask-place]")).toBeNull();
  });
});
