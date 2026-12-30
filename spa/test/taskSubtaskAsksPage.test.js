/** @vitest-environment jsdom */
// #1229: a parent's task page shows its asking sub-tasks in the rail, cold
// from the cache before `tasks.get` answers, and a review page does too.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { columns, task as wireTask } from "./trackerWireFixture.js";
import { alertOf } from "./alertsFixture.js";
import { painted } from "./waits.js";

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

let host, page, cache, trackerCache, mountTaskPage;

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = '<div id="pane"></div>';
  host = document.querySelector("#pane");
  cache = await import("../src/core/localCache.js");
  trackerCache = await import("../src/core/trackerCache.js");
  await trackerCache.writeTasksRecord("dev-1", "proj-1", trackerCache.tasksRecord([parent, asking], columns()));
  for (const detail of [parent, asking]) await trackerCache.writeTaskRecord("dev-1", "proj-1", detail.id, { task: detail, timeline: [] });
  await cache.writeCached(trackerCache.tasksQueryAddress("dev-1", "proj-1", params), trackerCache.tasksRecord([asking], columns(), 100));
  const { rememberSubtaskSupport } = await import("../src/core/taskSubtaskSupport.js");
  await rememberSubtaskSupport("dev-1", { tasks: { subtasks: true, listSubtasks: true } });
  ({ mountTaskPage } = await import("../src/core/trackerTaskPage.js"));
});

afterEach(() => page?.dispose());

function mount(taskId) {
  page = mountTaskPage(host, {
    deviceId: "dev-1", projectId: "proj-1", projectKey: "dev-1|proj-1", taskId,
    callRpc: () => new Promise(() => {}),
    catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }),
    feed: () => ({ items: [], workspaces: [] }), navigate: () => {},
  });
}

const strip = () => host.querySelector("[data-subtasks-strip]");
const stripRows = () => [...strip().querySelectorAll("[data-subtask-ask]")];
const firstAsk = () => painted(() => strip()?.querySelector("[data-subtask-ask]"), host);
const showAll = () => strip().querySelector("[data-subtasks-show]");
const sheet = () => document.querySelector('[role="dialog"]');

it("links the asking sub-task from the strip and keeps its context in the sheet", async () => {
  mount("p-1");
  await firstAsk();
  expect(stripRows()).toHaveLength(1);
  const [link] = stripRows();
  expect(link.querySelector(".subtask-ask-number").textContent).toBe("#1220");
  expect(link.querySelector(".subtask-ask-title").textContent).toBe("Board shows asks");
  expect(link.querySelector(".subtask-ask-reason").textContent).toBe("Assigned to you");
  expect(link.getAttribute("href")).toContain("c-20");
  showAll().click();
  const row = sheet().querySelector('[data-subtask-row="c-20"]');
  expect(row.querySelector(".subtask-ask-reason").textContent).toBe("Assigned to you");
  expect(row.querySelector("a").getAttribute("href")).toContain("c-20");
});

it("keeps review task asks accessible without exposing child management", async () => {
  const review = { ...parent, review_summary: { status: "open" } };
  await trackerCache.writeTaskRecord("dev-1", "proj-1", parent.id, { task: review, timeline: [] });
  mount("p-1");
  await firstAsk();
  expect(stripRows()).toHaveLength(1);
  expect(strip().closest(".task-page-head")).not.toBeNull();
  expect(stripRows()[0].getAttribute("href")).toContain("c-20");
  expect(strip().querySelector("progress").hidden).toBe(true);
  expect(showAll().hidden).toBe(true);
  expect(host.querySelector('[data-action="subtasks"]')).toBeNull();

  const children = Array.from({ length: 5 }, (_, index) => ({
    ...asking, id: `review-ask-${index}`, number: 1220 + index,
  }));
  await cache.writeCached(trackerCache.tasksQueryAddress("dev-1", "proj-1", params), trackerCache.tasksRecord(children, columns(), 200));
  await trackerCache.writeTaskRecord("dev-1", "proj-1", parent.id, {
    task: { ...review, subtasks: { ...review.subtasks, asks_open: 5 } }, timeline: [],
  });
  await vi.waitFor(() => expect(stripRows()).toHaveLength(3));
  expect(strip().textContent).toContain("+2 more need you");
  expect(showAll().hidden).toBe(false);
  showAll().click();
  expect([...sheet().querySelectorAll("[data-subtask-ask]")].map((link) => link.dataset.subtaskAsk))
    .toEqual(children.map((child) => child.id));
  expect(sheet().querySelector('[role="tablist"], [data-subtask-add], [data-subtask-place]')).toBeNull();
});

it("uses a review's cached child title and status when an alert arrives", async () => {
  const alerts = await import("../src/core/alertCache.js");
  await alerts.rememberAlertSupport("dev-1", { alerts: { v1: true } });
  const review = { ...parent, review_summary: { status: "open" } };
  await trackerCache.writeTaskRecord("dev-1", "proj-1", parent.id, { task: review, timeline: [] });
  mount("p-1");
  await painted(() => strip()?.closest(".task-page-head"), host);
  await alerts.writeAlerts("dev-1", [alertOf({
    source: { kind: "task", task_id: asking.id, number: asking.number, comment_id: "comment" },
    place: { project_id: "proj-1", task_ids: [asking.id, parent.id] }, title: "Previous title",
  })]);
  await vi.waitFor(() => expect(strip().querySelector(".task-subtask-title")?.textContent).toBe(asking.title));
  expect(strip().querySelector(".task-status").textContent).toBe("Backlog");
  expect(showAll().hidden).toBe(true);
  expect(strip().querySelector("[data-subtask-place]")).toBeNull();
});

it("hides the strip on a child with no sub-tasks and opens an empty sheet from More task actions", async () => {
  mount("c-20");
  await vi.waitFor(() => expect(strip()?.hidden).toBe(true));
  const menu = host.querySelector("[data-task-more]");
  menu.click();
  host.querySelector('[data-action="subtasks"]').click();
  await vi.waitFor(() => expect(sheet()).not.toBeNull());
  expect(sheet().querySelector("[data-subtask-add]")).not.toBeNull();
});

it("keeps the strip and its two ask rows while a 29-child task grows to five asks", async () => {
  const children = Array.from({ length: 29 }, (_, index) => ({
    ...asking, id: `child-${index}`, number: 1300 + index, status: index < 5 ? "ready" : "done",
  }));
  const askingChildren = (count) => children.slice(0, count);
  const writeAsks = (count) => cache.writeCached(trackerCache.tasksQueryAddress("dev-1", "proj-1", params),
    trackerCache.tasksRecord(askingChildren(count), columns(), count * 100));
  const writeParent = (asks, done) => trackerCache.writeTaskRecord("dev-1", "proj-1", parent.id, {
    timeline: [], task: { ...parent, subtasks: { required: 29, required_done: done, asks_open: asks } },
  });
  await writeParent(2, 26);
  await writeAsks(2);
  mount("p-1");
  await firstAsk();
  expect(stripRows()).toHaveLength(2);
  const standing = strip();
  const head = standing.querySelector("[data-subtasks-head]");
  const count = standing.querySelector(".task-progress-count");
  const progress = standing.querySelector("progress");
  const firstRow = stripRows()[0];
  expect(standing.querySelectorAll(":scope > :not([hidden])")).toHaveLength(2);
  expect(count.textContent).toBe("26/29");
  expect(progress.value).toBe(26);
  expect(standing.textContent).not.toContain("more need you");

  await writeAsks(5);
  await writeParent(5, 25);
  await vi.waitFor(() => expect(standing.textContent).toContain("+2 more need you"));
  await vi.waitFor(() => expect(count.textContent).toBe("25/29"));
  expect(stripRows()).toHaveLength(3);
  expect(stripRows()[0]).toBe(firstRow);
  expect(strip()).toBe(standing);
  expect(strip().querySelector("[data-subtasks-head]")).toBe(head);
  expect(strip().querySelector(".task-progress-count")).toBe(count);
  expect(strip().querySelector("progress")).toBe(progress);
  expect(progress.value).toBe(25);
});
