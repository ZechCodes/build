/** @vitest-environment jsdom */
// A task conversation's related tasks (#231): which groups its floating pill
// offers, what each one's panel lists, and what is read only while it is open.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { columns, task as wireTask } from "./trackerWireFixture.js";

const scopes = vi.hoisted(() => ({ held: [] }));
vi.mock("../src/core/scopedSyncRegistry.js", () => ({
  registerScopedSync: (registration) => {
    scopes.held.push(registration);
    return () => { scopes.held = scopes.held.filter((held) => held !== registration); };
  },
  projectSyncScope: (projectId, filters = {}) => ({ kind: "project_tasks", project_id: projectId, filters }),
}));
const blocks = vi.hoisted(() => vi.fn());
vi.mock("../src/core/taskWaitingOnActions.js", () => ({ createTaskWaitingOnActions: () => ({ blocks }) }));
const notifyError = vi.hoisted(() => vi.fn());
vi.mock("../src/core/notify.js", () => ({ notifyError }));

const DEVICE = "dev-1", PROJECT = "p1", TASK = "task-1";
const place = { deviceId: DEVICE, projectId: PROJECT, taskId: TASK };
const edge = (number, over = {}) => ({
  task_id: `task-${number}`, number, title: `Linked ${number}`, state: "open", status: "in_progress", resolved: false, ...over,
});
const child = (number, over = {}) => wireTask({
  id: `child-${number}`, project_id: PROJECT, number, title: `Step ${number}`, status: "ready",
  links: { workspace_ids: [], branches: [], commits: [], conversation_ids: [], parent_task_id: TASK }, ...over,
});
const task = (over = {}) => wireTask({ id: TASK, project_id: PROJECT, number: 231, title: "Header", ...over });
const related = {
  subtasks: { required: 2, required_done: 1, later_open: 1, reviews_open: 1, asks_open: 0 },
  dependencies: { waiting_on: [edge(207)], blocks: [edge(212), edge(213)], blocks_count: 3, blocks_next_cursor: "more" },
};

let host, relations, cache, trackerCache, waitingCache, waitingSupport;
const pill = (id) => host.querySelector(`[data-floating-panel="${id}"]`);
const offered = () => [...host.querySelectorAll("[data-floating-panel]")].map((button) => button.getAttribute("aria-label"));
const rows = () => [...host.querySelectorAll("[data-floating-panels-body] li")];
const words = () => rows().map((row) => [...row.children].map((part) => part.textContent.trim()).join(" | "));
const note = () => host.querySelector("[data-task-relation-note]");
const more = () => host.querySelector("[data-task-relation-more]");
const greet = (waitingOn) => waitingSupport.rememberTaskWaitingOnSupport(DEVICE, { tasks: { waitingOn } });
/** The kinds of record subscribed to from now on and not yet let go. */
function watchedKinds() {
  const held = new Set(), subscribe = cache.subscribeCache;
  vi.spyOn(cache, "subscribeCache").mockImplementation((address, listen) => {
    const watch = { kind: address.kind }, stop = subscribe(address, listen);
    held.add(watch);
    return () => { held.delete(watch); stop(); };
  });
  return () => [...held].map((watch) => watch.kind);
}
const update = (over = related) => relations.update(over && task(over), { columns: columns() });
const writeChildren = (children) => trackerCache.writeTasksQueryRecord(DEVICE, PROJECT,
  { project_id: PROJECT, parent_task_id: TASK }, trackerCache.tasksRecord(children, columns()));

beforeEach(async () => {
  vi.resetModules();
  scopes.held = [];
  blocks.mockReset();
  notifyError.mockReset();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  cache = await import("../src/core/localCache.js");
  trackerCache = await import("../src/core/trackerCache.js");
  waitingCache = await import("../src/core/taskWaitingOnCache.js");
  const support = await import("../src/core/taskSubtaskSupport.js");
  waitingSupport = await import("../src/core/taskWaitingOnSupport.js");
  await cache.writeCached(support.subtaskSupportAddress(DEVICE), { subtasks: true, listSubtasks: true });
  await greet(true);
  const { mountTaskChatRelations } = await import("../src/core/taskChatRelations.js");
  document.body.innerHTML = "<div><div id=host></div><div></div></div>";
  host = document.querySelector("#host");
  relations = mountTaskChatRelations(host, { ...place, call: vi.fn() });
});
afterEach(() => relations.dispose());

describe("which groups are offered", () => {
  it("counts each from the task's own record, in reading order", () => {
    update();
    expect(offered()).toEqual(["Sub-tasks, 3", "Prerequisites, 1", "Blocked by this task, 3"]);
  });

  it("leaves out a group with nothing in it, and the pill with no groups", () => {
    update({ dependencies: { waiting_on: [], blocks: [edge(212)], blocks_count: 1 } });
    expect(offered()).toEqual(["Blocked by this task, 1"]);
    update({});
    expect(host.hidden).toBe(true);
    update(null);
    expect(host.hidden).toBe(true);
  });

  it("follows the record while a panel is open, and reads nothing for the closed ones", () => {
    update();
    pill("prerequisites").click();
    expect(scopes.held).toEqual([]);
    update({ ...related, dependencies: { ...related.dependencies, waiting_on: [edge(207, { status: "done" }), edge(208)] } });
    expect(offered()[1]).toBe("Prerequisites, 2");
    expect(words()).toEqual(["#207 Linked 207 | Done", "#208 Linked 208 | In progress"]);
  });
});

describe("what a panel lists", () => {
  it("links each prerequisite to its own page and says its column", () => {
    update({ dependencies: { waiting_on: [edge(207, { title: "<b>Bold</b>" }), edge(208, { state: "closed" })] } });
    pill("prerequisites").click();
    expect(words()).toEqual(["#207 <b>Bold</b> | In progress", "#208 Linked 208 | Closed"]);
    const href = rows()[0].querySelector("a").getAttribute("href");
    expect(href).toContain("task-207");
    expect(href.startsWith("#")).toBe(true);
    expect(more().hidden).toBe(true);
  });

  it("keeps a row's element, and the focus on it, when the record is written again", () => {
    update();
    pill("prerequisites").click();
    const link = rows()[0].querySelector("a");
    link.focus();
    update();
    expect(rows()[0].querySelector("a")).toBe(link);
    expect(document.activeElement).toBe(link);
  });

  it("lists the open, done and set-aside sub-tasks, not the reviews, closed or finished later ones", async () => {
    await writeChildren([
      child(5, { later: true }), child(4, { status: "done" }), child(3),
      child(6, { state: "closed" }), child(7, { later: true, status: "done" }),
      child(8, { review_summary: { task_id: "child-8", status: "open", version: 1 } }),
    ]);
    update();
    pill("subtasks").click();
    await vi.waitFor(() => expect(words()).toEqual(["#3 Step 3 | Ready", "#4 Step 4 | Done", "#5 Step 5 | Ready"]));
    expect(note().hidden).toBe(true);
  });

  it("asks for the sub-tasks only while their panel is open, and shows them as they land", async () => {
    update();
    expect(scopes.held).toEqual([]);
    pill("subtasks").click();
    await vi.waitFor(() => expect(scopes.held.map(({ scope }) => scope.filters)).toEqual([{ parent_task_id: TASK }]));
    await vi.waitFor(() => expect(note().textContent).toBe("Loading sub-tasks…"));
    expect(note().hidden).toBe(false);
    await writeChildren([child(3)]);
    await vi.waitFor(() => expect(words()).toEqual(["#3 Step 3 | Ready"]));
    pill("prerequisites").click();
    expect(scopes.held).toEqual([]);
    expect(words()).toEqual(["#207 Linked 207 | In progress"]);
  });

  it("returns to the project cache when the bridge drops scoped sub-task lists", async () => {
    const { rememberSubtaskSupport } = await import("../src/core/taskSubtaskSupport.js");
    await trackerCache.writeTasksRecord(DEVICE, PROJECT, trackerCache.tasksRecord([child(3)], columns()));
    await writeChildren([child(4)]);
    update();
    pill("subtasks").click();
    await vi.waitFor(() => expect(words()).toEqual(["#4 Step 4 | Ready"]));
    await rememberSubtaskSupport(DEVICE, { tasks: { subtasks: true } });
    await vi.waitFor(() => expect(words()).toEqual(["#3 Step 3 | Ready"]));
    expect(scopes.held).toEqual([]);
  });

  it("reads further dependents on request and keeps them listed", async () => {
    await trackerCache.writeTaskRecord(DEVICE, PROJECT, TASK, { task: task(related), timeline: [] });
    blocks.mockImplementation(({ cursor }) => waitingCache.cacheTaskWaitingOnBlocks(DEVICE, PROJECT, TASK,
      { blocks: [edge(214)], next_cursor: null }, { cursor }));
    relations.update((await trackerCache.readTaskRecord(DEVICE, PROJECT, TASK)).task, { columns: columns() });
    pill("blocked").click();
    expect(rows()).toHaveLength(2);
    await vi.waitFor(() => expect(more().hidden).toBe(false));
    more().click();
    expect(blocks).toHaveBeenCalledWith({ cursor: "more" });
    await vi.waitFor(() => expect(rows()).toHaveLength(3));
    expect(more().hidden).toBe(true);
  });

  it("offers further dependents once the device's greeting says it can list them, without reopening", async () => {
    await greet(false);
    update();
    pill("blocked").click();
    expect(rows()).toHaveLength(2);
    expect(more().hidden).toBe(true);
    await greet(true);
    await vi.waitFor(() => expect(more().hidden).toBe(false));
  });

  it("stops offering further dependents when the device is downgraded, without reopening", async () => {
    update();
    pill("blocked").click();
    await vi.waitFor(() => expect(more().hidden).toBe(false));
    await greet(false);
    await vi.waitFor(() => expect(more().hidden).toBe(true));
    expect(rows()).toHaveLength(2);
  });

  it("follows the device's greetings only while the panel is open", () => {
    const watched = watchedKinds();
    update();
    expect(watched()).not.toContain("task-waiting-on-support");
    pill("blocked").click();
    expect(watched()).toContain("task-waiting-on-support");
    pill("prerequisites").click();
    expect(watched()).not.toContain("task-waiting-on-support");
  });

  it("says when more could not be read, and lets it be asked again", async () => {
    blocks.mockRejectedValue(new Error("offline"));
    update();
    pill("blocked").click();
    await vi.waitFor(() => expect(more().hidden).toBe(false));
    more().click();
    expect(more().disabled).toBe(true);
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalledWith("Could not load more tasks", "offline"));
    expect(more().disabled).toBe(false);
  });
});

it("lets go of what it held when the conversation goes", async () => {
  update();
  pill("subtasks").click();
  await vi.waitFor(() => expect(scopes.held).toHaveLength(1));
  relations.dispose();
  expect(scopes.held).toEqual([]);
  expect(host.childElementCount).toBe(0);
});
