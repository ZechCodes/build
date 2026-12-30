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
import { alertOf } from "./alertsFixture.js";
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
const dialog = () => document.querySelector('[role="dialog"]');
const showAll = () => host.querySelector("[data-subtasks-show]");
const choose = (filter) => dialog().querySelector(`[data-subtasks-filter="${filter}"]`).click();
const ids = () => [...dialog().querySelectorAll("[data-subtask-row]")].map((row) => row.dataset.subtaskRow);
const press = (childId, action) => dialog().querySelector(`[data-subtask-id="${childId}"][data-subtask-place="${action}"]`).click();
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

async function mount({ open = true, detail = parent } = {}) {
  section = mountTaskSubtasks(host, { deviceId: "dev-1", projectId: "proj-1", taskId: "p-1", call });
  await section.ready;
  section.update(detail, { reviewsHtml: '<a class="task-work-review-chip">Review #5 · Open</a>' });
  await flush();
  if (open) showAll().click();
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
  it("draws one progress line and opens the full list on Open", async () => {
    await seed();
    await mount({ open: false });
    expect(host.hidden).toBe(false);
    expect(host.querySelectorAll("[data-subtask-row], [data-subtask-ask]")).toHaveLength(0);
    expect(host.querySelector(".task-progress-count").textContent).toBe("1/3");
    expect(dialog()).toBeNull();
    showAll().click();
    expect(dialog().getAttribute("aria-modal")).toBe("true");
    expect(dialog().querySelector('[aria-selected="true"]').textContent.trim()).toBe("Open 2");
    expect(ids()).toEqual(["c-3", "c-6"]);
    choose("done");
    expect(ids()).toEqual(["c-2"]);
    choose("later");
    expect(ids()).toEqual(["c-4"]);
    expect(dialog().querySelector("[data-subtasks-reviews]").textContent).toContain("Review #5");
    expect(call).not.toHaveBeenCalled();
  });

  it("keeps a discarded child in Closed and out of the completed progress count", async () => {
    const closed = { ...labelledOnly, state: "closed" };
    await seed({ scopedChildren: [childDone, childOpen, closed] });
    await mount();
    expect(host.querySelector(".task-progress-count").textContent).toBe("1/2");
    choose("done");
    expect(ids()).toEqual(["c-2"]);
    choose("closed");
    expect(dialog().querySelector('[aria-selected="true"]').textContent.trim()).toBe("Closed 1");
    expect(ids()).toEqual(["c-6"]);
  });

  it("keeps discarded later children in Closed and out of progress", async () => {
    await seed({ scopedChildren: [{ ...childLater, state: "closed" }] });
    await mount();
    expect(host.querySelector("progress").hidden).toBe(true);
    choose("closed");
    expect(ids()).toEqual(["c-4"]);
  });

  it("reads the project's whole cached list before the parent's scoped list lands", async () => {
    await seed({ scopedChildren: null });
    await mount();
    expect(ids()).toEqual(["c-3", "c-6"]);
    expect(wire.register).toHaveBeenCalledWith(expect.objectContaining({ queryParams: childParams }));
  });

  it("keeps the detail's counts while only the project's whole list is read, as the board card does", async () => {
    await seed({ scopedChildren: null });
    await cache.writeCached(trackerCache.tasksAddress("dev-1", "proj-1"),
      trackerCache.tasksRecord([parent, childDone, childLater, loose], columns(), 100));
    await mount();
    expect(ids()).toEqual([]);
    expect(host.querySelector(".task-progress-count").textContent).toBe("1/3");
  });

  it("counts the whole list's rows when the bridge lists no sub-task scope", async () => {
    await seed({ scopedChildren: null, support: false });
    const { rememberSubtaskSupport } = await import("../src/core/taskSubtaskSupport.js");
    await rememberSubtaskSupport("dev-1", { tasks: { subtasks: true, listSubtasks: false } });
    await cache.writeCached(trackerCache.tasksAddress("dev-1", "proj-1"),
      trackerCache.tasksRecord([parent, childDone, childOpen, childLater, loose], columns(), 100));
    await mount();
    expect(ids()).toEqual(["c-3"]);
    expect(host.querySelector(".task-progress-count").textContent).toBe("1/2");
  });

  it("shows a progress line when the only sub-tasks are for later", async () => {
    await seed({ scopedChildren: [childLater] });
    await mount();
    expect(host.querySelector("[data-subtasks-strip]").hidden).toBe(false);
    expect(host.querySelector(".task-progress-count").textContent).toBe("0/1");
    expect(ids()).toEqual([]);
    choose("later");
    expect(ids()).toEqual(["c-4"]);
  });

  it("hides the strip with no children and can open the sheet from the header action", async () => {
    await seed({ scopedChildren: [] });
    await mount({ open: false, detail: { ...parent, subtasks: {} } });
    expect(host.querySelector("[data-subtasks-strip]").hidden).toBe(true);
    const opener = document.createElement("button");
    document.body.append(opener);
    section.open(opener);
    expect(dialog().querySelector("[data-subtasks-empty]").hidden).toBe(false);
    expect(dialog().querySelector("[data-subtask-add]")).not.toBeNull();
  });

});

describe("alerts in the folded strip", () => {
  const rows = () => [...host.querySelectorAll("[data-subtask-row]")];
  const foldedIds = () => rows().map(row => row.dataset.subtaskRow);
  const header = () => host.querySelector("[data-subtasks-unread] attention-pill:not([hidden])");
  const alertOn = (child, fields = {}) => alertOf({
    source: { kind: "task", task_id: child.id, number: child.number, comment_id: "comment" },
    place: { project_id: "proj-1", task_ids: [child.id, parent.id] }, title: child.title, ...fields,
  });
  let writeAlerts;
  beforeEach(async () => {
    const alerts = await import("../src/core/alertCache.js");
    await alerts.rememberAlertSupport("dev-1", { alerts: { v1: true } });
    writeAlerts = (...changes) => alerts.writeAlerts("dev-1", changes);
  });

  it("lists every alerting task once in number order, with the sheet's cached titles and columns", async () => {
    const renamed = { ...childOpen, title: "Choose a build", status: "in_review" };
    await seed({ scopedChildren: [labelledOnly, childLater, renamed, childDone] });
    await writeAlerts(alertOn(labelledOnly), alertOn(childLater, { kind: "update" }),
      alertOn(childDone), alertOn(childOpen), alertOn(childOpen), alertOn(parent));
    await mount({ open: false });
    expect(foldedIds()).toEqual(["c-2", "c-3", "c-4", "c-6"]);
    expect(header().title).toContain("4 questions");
    const row = rows()[1];
    expect(row.querySelector("a").getAttribute("href")).toContain("/tasks/c-3");
    expect(row.querySelector(".task-subtask-title").textContent).toBe(renamed.title);
    expect(row.querySelector(".task-status").textContent).toBe("In review");
    expect(row.querySelector(".alert-ask").title).toBe("2 questions");
    expect(rows()[2].querySelector(".alert-update")).not.toBeNull();
    expect(host.querySelector("[data-subtask-place], [data-draws-alert]")).toBeNull();
    expect(call).not.toHaveBeenCalled();
    showAll().click();
    expect(foldedIds()).toEqual([]);
    expect(ids()).toEqual(["c-3", "c-6"]);
    dialog().querySelector("[data-subtasks-close]").click();
    await vi.waitFor(() => expect(foldedIds()).toEqual(["c-2", "c-3", "c-4", "c-6"]));
  });

  it("tracks the header through arrivals, answers, snoozes and dismissals without remounting", async () => {
    await seed({ scopedChildren: null });
    const ask = alertOn(childOpen);
    const update = alertOn(childLater, { kind: "update" });
    await writeAlerts(alertOn(labelledOnly, { holder: { kind: "agent", agent_id: "a" } }),
      alertOn(childDone, { snooze: { until: null } }));
    await mount({ open: false });
    expect(foldedIds()).toEqual([]);
    expect(header()).toBeNull();
    await writeAlerts(ask, update);
    await vi.waitFor(() => expect(foldedIds()).toEqual(["c-3", "c-4"]));
    expect(header().textContent).toBe("?");
    await writeAlerts({ ...ask, state: "answered", revision: ask.revision + 10 });
    await vi.waitFor(() => expect(foldedIds()).toEqual(["c-4"]));
    expect(header().textContent).toBe("!");
    await writeAlerts({ ...update, snooze: { until: null }, revision: update.revision + 11 });
    await vi.waitFor(() => expect(header()).toBeNull());
    expect(foldedIds()).toEqual([]);
    await writeAlerts({ ...update, revision: update.revision + 12 });
    await vi.waitFor(() => expect(foldedIds()).toEqual(["c-4"]));
    await writeAlerts({ ...update, state: "cleared", revision: update.revision + 13 });
    await vi.waitFor(() => expect(header()).toBeNull());
    expect(foldedIds()).toEqual([]);
  });

  it("shows only passed-up alerts from muted tasks and respects a task snooze", async () => {
    await seed();
    const muted = { ...childOpen, level: "muted" };
    const writeList = (child) => cache.writeCached(trackerCache.tasksAddress("dev-1", "proj-1"),
      trackerCache.tasksRecord([parent, child], columns()));
    await writeList(muted);
    const ask = alertOn(muted);
    await writeAlerts(ask);
    await mount({ open: false });
    expect(header()).toBeNull();
    expect(foldedIds()).toEqual([]);
    await writeAlerts({ ...ask, surfaced: [{ agent_id: "a" }], revision: ask.revision + 1 });
    await vi.waitFor(() => expect(foldedIds()).toEqual([muted.id]));
    expect(header().textContent).toBe("?");
    await writeList({ ...muted, snooze: { until: null } });
    await vi.waitFor(() => expect(header()).toBeNull());
    expect(foldedIds()).toEqual([]);
  });

  it("links a nested source even when the alert reaches the cache before its task", async () => {
    await seed();
    const nested = task({ id: "nested", number: 42, title: "Check the result" });
    await writeAlerts(alertOn(nested, { place: { project_id: "proj-1", task_ids: [nested.id, childOpen.id, parent.id] } }));
    await mount({ open: false });
    expect(foldedIds()).toEqual([nested.id]);
    expect(rows()[0].textContent).toContain(nested.title);
    expect(rows()[0].querySelector("a").getAttribute("href")).toContain("/tasks/nested");
    expect(rows()[0].querySelector(".alert-ask")).not.toBeNull();
    const link = rows()[0].querySelector("a");
    await cache.writeCached(trackerCache.tasksAddress("dev-1", "proj-1"),
      trackerCache.tasksRecord([parent, childOpen, { ...nested, status: "ready", links: { parent_task_id: childOpen.id } }], columns(), 200));
    await vi.waitFor(() => expect(rows()[0].querySelector(".task-status")?.textContent).toBe("Ready"));
    expect(rows()[0].querySelector("a")).toBe(link);
  });
});

describe("an older bridge", () => {
  it("hides the section and its controls, and asks for no scope", async () => {
    await seed({ support: false });
    await mount({ open: false });
    expect(host.hidden).toBe(true);
    expect(wire.register).not.toHaveBeenCalled();
  });
});

describe("placing a child", () => {
  it("marks it later in the cache before the bridge answers", async () => {
    await seed();
    await mount();
    await vi.waitFor(() => expect(document.activeElement).toBe(dialog().querySelector("[data-subtasks-close]")));
    const field = dialog().querySelector("[data-subtask-title]");
    field.value = "half typed";
    field.focus();
    const sent = called(call);
    press("c-3", "later");
    // The row moves before the call goes out (optimistic): wait for both.
    await Promise.all([sent, painted(() => ids().join() === "c-6", dialog())]);
    expect(rowOf(await scoped(), "c-3").later).toBe(true);
    expect(rowOf(await whole(), "c-3").later).toBe(true);
    expect(call).toHaveBeenCalledWith("tasks.update", { task_id: "c-3", later: true });
    expect(dialog().querySelector("[data-subtask-title]")).toBe(field);
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("half typed");
    expect(host.querySelector(".task-progress-count").textContent).toBe("1/2");
    choose("later");
    expect(ids()).toEqual(["c-3", "c-4"]);
  });

  it("puts a refused promotion back and says why", async () => {
    call = vi.fn(async () => { throw new Error("no such task"); });
    await seed();
    await mount();
    choose("later");
    press("c-4", "promote");
    // The reason and the restored row can paint in either order: wait for both.
    await painted(() => dialog().querySelector("[data-subtasks-error]").textContent.includes("no such task")
      && ids().join() === "c-4", dialog());
    choose("open");
    expect(ids()).toEqual(["c-3", "c-6"]);
    expect(rowOf(await scoped(), "c-4").later).toBe(true);
    expect(rowOf(await whole(), "c-4").later).toBe(true);
  });

  it("promotes it and keeps it promoted once the bridge agrees", async () => {
    call = vi.fn(async () => ({}));
    await seed();
    await mount();
    const sent = called(call);
    choose("later");
    press("c-4", "promote");
    await Promise.all([sent, painted(() => ids().length === 0, dialog())]);
    choose("open");
    expect(ids()).toEqual(["c-3", "c-4", "c-6"]);
    expect(rowOf(await scoped(), "c-4").later).toBe(false);
  });

  it("detaches it from this parent", async () => {
    call = vi.fn(async () => ({}));
    await seed();
    await mount();
    const sent = called(call);
    press("c-3", "detach");
    await Promise.all([sent, painted(() => ids().join() === "c-6", dialog())]);
    expect(call).toHaveBeenCalledWith("tasks.update", { task_id: "c-3", parent_task_id: null });
  });

  it("refuses without sending when the bridge it reaches has no sub-tasks", async () => {
    wire.capabilities = { tasks: {} };
    await seed();
    await mount();
    press("c-3", "later");
    await painted(() => dialog().querySelector("[data-subtasks-error]").textContent.includes("Update it")
      && ids().join() === "c-3,c-6", dialog());
    expect(call).not.toHaveBeenCalled();
    expect(ids()).toEqual(["c-3", "c-6"]);
    expect(rowOf(await scoped(), "c-3").later).not.toBe(true);
    expect(dialog().querySelector("[data-subtasks-error]").textContent).toContain("Update it");
  });
});

describe("Add sub-task", () => {
  it("files a child of this task and lists it once the bridge numbers it", async () => {
    const filed = task({ id: "c-7", number: 7, title: "Third piece", links: { parent_task_id: "p-1" } });
    call = vi.fn(async () => ({ task: filed }));
    await seed();
    await mount();
    const field = dialog().querySelector("[data-subtask-title]");
    field.value = "Third piece";
    dialog().querySelector("[data-subtask-add]").dispatchEvent(new Event("submit", { cancelable: true }));
    await painted(() => ids().includes("c-7"), dialog());
    expect(call).toHaveBeenCalledWith("tasks.create", { project_id: "proj-1", title: "Third piece", parent_task_id: "p-1" });
    expect(ids()).toEqual(["c-3", "c-6", "c-7"]);
    expect(field.value).toBe("");
    expect(rowOf(await whole(), "c-7")).toBeTruthy();
  });

  it("gives the title back when the bridge refuses", async () => {
    call = vi.fn(async () => { throw new Error("title too long"); });
    await seed();
    await mount();
    const field = dialog().querySelector("[data-subtask-title]");
    field.value = "Third piece";
    dialog().querySelector("[data-subtask-add]").dispatchEvent(new Event("submit", { cancelable: true }));
    await painted(() => dialog().querySelector("[data-subtasks-error]").textContent.includes("title too long"), dialog());
    expect(field.value).toBe("Third piece");
    expect(dialog().querySelector("[data-subtasks-error]").textContent).toContain("title too long");
  });
});
