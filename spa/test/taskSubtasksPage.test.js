/** @vitest-environment jsdom */
// The task page's Sub-tasks section (#1228), mounted over a real cache with
// the bridge played by `call`: a cold paint from what is cached, placements
// that land in the cache before the call and come back out on a refusal,
// Add sub-task, and an older bridge's page with no section at all.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

const wire = vi.hoisted(() => ({ capabilities: { tasks: { subtasks: true, listSubtasks: true } }, register: vi.fn(), release: vi.fn() }));
vi.mock("../src/core/scopedSyncRegistry.js", () => ({
  registerScopedSync: (...args) => { wire.register(...args); return wire.release; },
  projectSyncScope: (projectId, filters = {}) => ({ kind: "project_tasks", project_id: projectId, filters }),
  taskSyncScope: (taskId) => ({ kind: "task", task_id: taskId }),
}));
vi.mock("../src/core/changeEvents.js", async (original) => ({
  ...(await original()),
  bridgeCapabilities: () => wire.capabilities,
}));
vi.mock("../src/core/deviceContexts.js", async (original) => ({
  ...(await original()),
  contextFor: () => ({ deviceId: "dev-1" }),
  whenGreeted: async (_context, dispatch) => ({ sent: dispatch(() => true), stands: () => true }),
}));

import { columns, task as wireTask } from "./trackerWireFixture.js";
import { called, painted } from "./waits.js";

const task = (over = {}) => wireTask({ project_id: "proj-1", ...over });
const parent = task({ id: "p-1", number: 1, title: "The ask", status: "in_progress",
  subtasks: { required: 3, required_done: 1, later_open: 1, reviews_open: 1, asks_open: 0 } });
const childDone = task({ id: "c-2", number: 2, title: "First piece", status: "done", links: { parent_task_id: "p-1" } });
const childOpen = task({ id: "c-3", number: 3, title: "Second piece", links: { parent_task_id: "p-1" } });
const childLater = task({ id: "c-4", number: 4, title: "Someday", later: true, links: { parent_task_id: "p-1" } });
const childReview = task({ id: "c-5", number: 5, title: "Review", review_summary: { status: "open" }, links: { parent_task_id: "p-1" } });
const labelledOnly = task({ id: "c-6", number: 6, title: "Labelled review", labels: ["review"], links: { parent_task_id: "p-1" } });
const loose = task({ id: "t-9", number: 9, title: "Loose" });
const childParams = { project_id: "proj-1", parent_task_id: "p-1" };

let host, section, cache, trackerCache, mountTaskSubtasks, call;
const flush = async () => {
  for (let i = 0; i < 30; i++) await new Promise((done) => setTimeout(done, 0));
};
const ids = (selector) => [...host.querySelectorAll(`${selector} [data-subtask-row]`)].map((row) => row.dataset.subtaskRow);
const press = (childId, action) => host.querySelector(`[data-subtask-id="${childId}"][data-subtask-place="${action}"]`).click();
const scoped = async () => (await cache.readCached(trackerCache.tasksQueryAddress("dev-1", "proj-1", childParams)))?.value?.tasks;
const whole = async () => (await cache.readCached(trackerCache.tasksAddress("dev-1", "proj-1")))?.value?.tasks;
const rowOf = (rows, id) => rows.find((row) => row.id === id);

async function seed({ support = true, scopedChildren = [childDone, childOpen, childLater, childReview, labelledOnly] } = {}) {
  await cache.writeCached(trackerCache.tasksAddress("dev-1", "proj-1"),
    trackerCache.tasksRecord([parent, childDone, childOpen, childLater, childReview, labelledOnly, loose], columns(), 100));
  if (scopedChildren) {
    await cache.writeCached(trackerCache.tasksQueryAddress("dev-1", "proj-1", childParams),
      trackerCache.tasksRecord(scopedChildren, columns(), 100));
  }
  if (support) {
    const { rememberSubtaskSupport } = await import("../src/core/taskSubtaskSupport.js");
    await rememberSubtaskSupport("dev-1", { tasks: { subtasks: true, listSubtasks: true } });
  }
}

async function mount() {
  section = mountTaskSubtasks(host, { deviceId: "dev-1", projectId: "proj-1", taskId: "p-1", call });
  await section.ready;
  section.update(parent, { reviewsHtml: '<a class="task-work-review-chip">Review #5 · Open</a>' });
  await flush();
}

beforeEach(async () => {
  vi.resetModules();
  wire.capabilities = { tasks: { subtasks: true, listSubtasks: true } };
  wire.register.mockClear(); wire.release.mockClear();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = '<div id="host" data-task-subtasks></div>';
  host = document.querySelector("#host");
  call = vi.fn(() => new Promise(() => {}));
  cache = await import("../src/core/localCache.js");
  trackerCache = await import("../src/core/trackerCache.js");
  ({ mountTaskSubtasks } = await import("../src/core/taskSubtasksPage.js"));
});
afterEach(() => section?.dispose());

describe("a cold paint", () => {
  it("draws required, later collapsed and reviews from the cache alone", async () => {
    await seed();
    await mount();
    expect(host.hidden).toBe(false);
    expect(ids("[data-subtasks-required]")).toEqual(["c-2", "c-3", "c-6"]);
    expect(ids("[data-subtasks-later-list]")).toEqual(["c-4"]);
    expect(host.querySelector("[data-subtasks-later]").open).toBe(false);
    expect(host.querySelector("[data-subtasks-later-count]").textContent).toBe("(1)");
    expect(host.querySelector("[data-subtasks-reviews]").textContent).toContain("Review #5");
    expect(host.querySelector(".task-progress-count").textContent).toBe("1 of 3");
    expect(call).not.toHaveBeenCalled();
  });

  it("reads the project's whole cached list before the parent's scoped list lands", async () => {
    await seed({ scopedChildren: null });
    await mount();
    expect(ids("[data-subtasks-required]")).toEqual(["c-2", "c-3", "c-6"]);
    expect(wire.register).toHaveBeenCalledWith(expect.objectContaining({ queryParams: childParams }));
  });

  it("keeps the detail's counts while only the project's whole list is read, as the board card does", async () => {
    await seed({ scopedChildren: null });
    await cache.writeCached(trackerCache.tasksAddress("dev-1", "proj-1"),
      trackerCache.tasksRecord([parent, childDone, childLater, loose], columns(), 100));
    await mount();
    expect(ids("[data-subtasks-required]")).toEqual(["c-2"]);
    expect(host.querySelector(".task-progress-count").textContent).toBe("1 of 3");
  });

  it("counts the whole list's rows when the bridge lists no sub-task scope", async () => {
    await seed({ scopedChildren: null, support: false });
    const { rememberSubtaskSupport } = await import("../src/core/taskSubtaskSupport.js");
    await rememberSubtaskSupport("dev-1", { tasks: { subtasks: true, listSubtasks: false } });
    await cache.writeCached(trackerCache.tasksAddress("dev-1", "proj-1"),
      trackerCache.tasksRecord([parent, childDone, childOpen, childLater, loose], columns(), 100));
    await mount();
    expect(ids("[data-subtasks-required]")).toEqual(["c-2", "c-3"]);
    expect(host.querySelector(".task-progress-count").textContent).toBe("1 of 2");
  });

  it("says so when a parent has none yet", async () => {
    await seed({ scopedChildren: [] });
    await cache.writeCached(trackerCache.tasksAddress("dev-1", "proj-1"), trackerCache.tasksRecord([parent], columns(), 100));
    await mount();
    expect(host.querySelector("[data-subtasks-empty]").hidden).toBe(false);
    expect(host.querySelector("[data-subtasks-later]").hidden).toBe(true);
  });
});

describe("an older bridge", () => {
  it("hides the section and its controls, and asks for no scope", async () => {
    await seed({ support: false });
    await mount();
    expect(host.hidden).toBe(true);
    expect(wire.register).not.toHaveBeenCalled();
  });
});

describe("placing a child", () => {
  it("marks it later in the cache before the bridge answers", async () => {
    await seed();
    await mount();
    const field = host.querySelector("[data-subtask-title]");
    field.value = "half typed";
    field.focus();
    const sent = called(call);
    press("c-3", "later");
    // The row moves before the call goes out (optimistic): wait for both.
    await Promise.all([sent, painted(() => ids("[data-subtasks-later-list]").join() === "c-3,c-4", host)]);
    expect(rowOf(await scoped(), "c-3").later).toBe(true);
    expect(rowOf(await whole(), "c-3").later).toBe(true);
    expect(call).toHaveBeenCalledWith("tasks.update", { task_id: "c-3", later: true });
    expect(host.querySelector("[data-subtask-title]")).toBe(field);
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("half typed");
    expect(host.querySelector(".task-progress-count").textContent).toBe("1 of 2");
  });

  it("puts a refused promotion back and says why", async () => {
    call = vi.fn(async () => { throw new Error("no such task"); });
    await seed();
    await mount();
    press("c-4", "promote");
    // The reason and the restored row can paint in either order: wait for both.
    await painted(() => host.querySelector("[data-subtasks-error]").textContent.includes("no such task")
      && ids("[data-subtasks-later-list]").join() === "c-4", host);
    expect(ids("[data-subtasks-required]")).toEqual(["c-2", "c-3", "c-6"]);
    expect(rowOf(await scoped(), "c-4").later).toBe(true);
    expect(rowOf(await whole(), "c-4").later).toBe(true);
  });

  it("promotes it and keeps it promoted once the bridge agrees", async () => {
    call = vi.fn(async () => ({}));
    await seed();
    await mount();
    const sent = called(call);
    press("c-4", "promote");
    await Promise.all([sent, painted(() => ids("[data-subtasks-required]").join() === "c-2,c-3,c-4,c-6", host)]);
    expect(host.querySelector("[data-subtasks-later]").hidden).toBe(true);
    expect(rowOf(await scoped(), "c-4").later).toBe(false);
  });

  it("detaches it from this parent", async () => {
    call = vi.fn(async () => ({}));
    await seed();
    await mount();
    const sent = called(call);
    press("c-3", "detach");
    await Promise.all([sent, painted(() => ids("[data-subtasks-required]").join() === "c-2,c-6", host)]);
    expect(call).toHaveBeenCalledWith("tasks.update", { task_id: "c-3", parent_task_id: null });
  });

  it("refuses without sending when the bridge it reaches has no sub-tasks", async () => {
    wire.capabilities = { tasks: {} };
    await seed();
    await mount();
    press("c-3", "later");
    await painted(() => host.querySelector("[data-subtasks-error]").textContent.includes("Update it")
      && ids("[data-subtasks-required]").join() === "c-2,c-3,c-6", host);
    expect(call).not.toHaveBeenCalled();
    expect(ids("[data-subtasks-required]")).toEqual(["c-2", "c-3", "c-6"]);
    expect(rowOf(await scoped(), "c-3").later).not.toBe(true);
    expect(host.querySelector("[data-subtasks-error]").textContent).toContain("Update it");
  });
});

describe("Add sub-task", () => {
  it("files a child of this task and lists it once the bridge numbers it", async () => {
    const filed = task({ id: "c-7", number: 7, title: "Third piece", links: { parent_task_id: "p-1" } });
    call = vi.fn(async () => ({ task: filed }));
    await seed();
    await mount();
    const field = host.querySelector("[data-subtask-title]");
    field.value = "Third piece";
    host.querySelector("[data-subtask-add]").dispatchEvent(new Event("submit", { cancelable: true }));
    await painted(() => ids("[data-subtasks-required]").includes("c-7"), host);
    expect(call).toHaveBeenCalledWith("tasks.create", { project_id: "proj-1", title: "Third piece", parent_task_id: "p-1" });
    expect(ids("[data-subtasks-required]")).toEqual(["c-2", "c-3", "c-6", "c-7"]);
    expect(field.value).toBe("");
    expect(rowOf(await whole(), "c-7")).toBeTruthy();
  });

  it("gives the title back when the bridge refuses", async () => {
    call = vi.fn(async () => { throw new Error("title too long"); });
    await seed();
    await mount();
    const field = host.querySelector("[data-subtask-title]");
    field.value = "Third piece";
    host.querySelector("[data-subtask-add]").dispatchEvent(new Event("submit", { cancelable: true }));
    await painted(() => host.querySelector("[data-subtasks-error]").textContent.includes("title too long"), host);
    expect(field.value).toBe("Third piece");
    expect(host.querySelector("[data-subtasks-error]").textContent).toContain("title too long");
  });
});
