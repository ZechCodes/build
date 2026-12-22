/** @vitest-environment jsdom */
// The Tasks tab with sub-tasks (#1224), mounted and painted from the cache
// alone: the bridge never answers in this file. Top-level cards on the
// board, a parent's progress, its children opened in place, and an older
// bridge's flat board.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  disarmChangeEvents: () => {},
  bridgeCapabilities: () => ({ changes: { subscriptions: true, kinds: ["tasks"] }, tasks: {} }),
  watchChanges: () => ({ dispose: () => {} }),
}));
vi.mock("../src/core/notify.js", () => ({ notifyError: () => {} }));
vi.mock("../src/core/deviceReconnect.js", () => ({
  deviceSession: () => null,
  deviceWatch: () => ({ away: () => true, reconnecting: () => true, moved: () => () => {} }),
}));

import { columns, task as wireTask } from "./trackerWireFixture.js";
import { announced, called, holds, painted } from "./waits.js";

const PROJECT_KEY = "dev-1|proj-1";
const task = (over = {}) => wireTask({ project_id: "proj-1", ...over });
const counts = (over = {}) => ({ required: 2, required_done: 1, later_open: 1, reviews_open: 0, asks_open: 0, ...over });
const parent = task({ id: "p-1", number: 1, title: "The ask", status: "in_progress", subtasks: counts() });
const loose = task({ id: "t-4", number: 4, title: "A loose task" });
const childDone = task({ id: "c-2", number: 2, title: "First piece", status: "done", links: { parent_task_id: "p-1" } });
const childLater = task({ id: "c-3", number: 3, title: "Someday", later: true, links: { parent_task_id: "p-1" } });
const childParams = { project_id: "proj-1", parent_task_id: "p-1" };

let host, pane, cache, trackerCache, ui, uiStore, readCache, mountTasksPane;
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((done) => setTimeout(done, 0));
};
const filtersAddress = () => ui.uiAddress({ deviceId: "dev-1", entityId: "proj-1", view: `tasks:${PROJECT_KEY}`, kind: "filters" });

async function seed({ support = true, saved = { view: "board" }, scopedChildren = null, whole = true, query = null, catalogue = [parent, childDone, childLater, loose] } = {}) {
  if (whole) {
    await cache.writeCached(trackerCache.tasksAddress("dev-1", "proj-1"),
      trackerCache.tasksRecord(catalogue, columns(), 100));
  }
  if (query) {
    await cache.writeCached(trackerCache.tasksQueryAddress("dev-1", "proj-1", query.params),
      trackerCache.tasksRecord(query.tasks, columns(), 200));
  }
  if (support) {
    const { rememberSubtaskSupport } = await import("../src/core/taskSubtaskSupport.js");
    await rememberSubtaskSupport("dev-1", { tasks: { subtasks: true, listSubtasks: true } });
  }
  if (scopedChildren) {
    await cache.writeCached(trackerCache.tasksQueryAddress("dev-1", "proj-1", childParams),
      trackerCache.tasksRecord(scopedChildren, columns(), 100));
  }
  await ui.updateUiState(filtersAddress(), () => saved);
}

function mount() {
  pane = mountTasksPane(host, {
    projectId: "proj-1", projectName: "Build", deviceId: "dev-1", projectKey: PROJECT_KEY,
    callRpc: vi.fn(() => new Promise(() => {})),
    catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }),
    feed: () => ({ workspaces: [], items: [] }), defaultView: "list", navigate: vi.fn(),
  });
}

/** Every frame the pane draws with a card on it, as it was drawn. */
function watchFrames() {
  const frames = [];
  const observer = new MutationObserver(() => {
    if (!host.querySelector(".task-card")) return;
    frames.push({ cards: cards().sort(), children: card("p-1") ? childTitles("p-1") : null,
      empty: Boolean(host.querySelector(".task-subtask-empty")) });
  });
  observer.observe(host, { childList: true, subtree: true });
  return frames;
}

// The Board under a label only the parent and one child wear: the pane's own
// query answers that narrowed list.
const labelled = (one) => ({ ...one, labels: ["x"] });
const labelQuery = async () => {
  const { taskListCacheParams, taskListParams } = await import("../src/core/trackerFilters.js");
  return taskListCacheParams(taskListParams("proj-1", { state: "open", label: "x" }));
};

const cards = () => [...host.querySelectorAll(".task-card")].map((card) => card.dataset.task);
const card = (id) => host.querySelector(`.task-card[data-task="${id}"]`);
const childTitles = (id) => [...card(id).querySelectorAll(".task-card-children .task-subtask-title")].map((one) => one.textContent);
const waitForCards = () => painted((root) => root.querySelector(".task-card"), host);
const mountBoard = async () => {
  mount();
  await waitForCards();
};
async function waitForParentRead() {
  const address = trackerCache.tasksQueryAddress("dev-1", "proj-1", childParams);
  const indexOfRead = () => readCache.mock.calls.findLastIndex(([asked]) =>
    Object.entries(address).every(([key, value]) => asked[key] === value));
  await called(readCache, () => indexOfRead() !== -1);
  // Join the read the pane already awaits. It applies the result before
  // this test continues, including when the scoped record is absent.
  await readCache.mock.results[indexOfRead()].value;
}

const waitForChildren = async (...titles) => {
  await painted(holds(() => expect(childTitles("p-1")).toEqual(titles)), host);
  await waitForParentRead();
  expect(childTitles("p-1")).toEqual(titles);
};
const showPress = () => host.querySelector("[data-task-show-subtasks]");
const savedUi = async () => (await uiStore.readUiRecord(filtersAddress()))?.value;
const waitForSavedUi = (assertion) => announced(
  (heard) => uiStore.subscribeUiRecords(filtersAddress(), heard), holds(async () => assertion(await savedUi())),
);

beforeEach(async () => {
  vi.resetModules();
  durable.release.mockClear(); durable.register.mockClear();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = '<div id="pane"></div>';
  host = document.querySelector("#pane");
  cache = await import("../src/core/localCache.js");
  const readCached = cache.readCached;
  readCache = vi.spyOn(cache, "readCached").mockImplementation(readCached);
  trackerCache = await import("../src/core/trackerCache.js");
  ui = await import("../src/core/localUiState.js");
  uiStore = await import("../src/core/localUiStore.js");
  ({ mountTasksPane } = await import("../src/core/trackerTasksPane.js"));
});
afterEach(() => {
  pane?.dispose();
  readCache?.mockRestore();
});

describe("a bridge that lists sub-tasks", () => {
  it("paints an opened parent cold from the cache: top-level cards, progress, and its scoped children", async () => {
    // The scoped record says something the whole list does not, so the
    // children are seen to come from the parent's own list.
    const scoped = [{ ...childDone, title: "First piece, as its scope says" }, childLater];
    await seed({ saved: { view: "board", expandedCards: ["p-1"] }, scopedChildren: scoped });
    mount();
    await waitForChildren("First piece, as its scope says", "Someday");
    await called(durable.register, (register) => register.mock.calls.some(([entry]) => entry.queryParams?.parent_task_id === "p-1"));

    expect(cards().sort()).toEqual(["p-1", "t-4"]);
    expect(card("p-1").querySelector(".task-progress-count").textContent).toBe("1/2");
    expect(card("p-1").querySelector("[data-subtasks-toggle]").getAttribute("aria-expanded")).toBe("true");
    expect(childTitles("p-1")).toEqual(["First piece, as its scope says", "Someday"]);
    expect(card("t-4").querySelector(".task-card-subtasks")).toBeNull();
    expect(durable.register).toHaveBeenCalledWith(expect.objectContaining({
      scope: { kind: "project_tasks", project_id: "proj-1", filters: { parent_task_id: "p-1" } },
      queryParams: childParams,
    }));
  });

  it("opens from the whole cached list until the parent's own list lands", async () => {
    await seed({ saved: { view: "board", expandedCards: ["p-1"] } });
    mount();
    await waitForChildren("First piece", "Someday");

    const landed = task({ id: "c-5", number: 5, title: "From the scope", links: { parent_task_id: "p-1" } });
    await cache.writeCached(trackerCache.tasksQueryAddress("dev-1", "proj-1", childParams),
      trackerCache.tasksRecord([landed], columns(), 100));
    await waitForChildren("From the scope");
  });

  it("opens a card under a filter from the whole project list, from the first frame", async () => {
    await seed({
      saved: { view: "board", filters: { label: "x" }, expandedCards: ["p-1"] },
      query: { params: await labelQuery(), tasks: [labelled(parent), labelled(childDone)] },
    });
    const frames = watchFrames();
    await mountBoard();
    await waitForParentRead();
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) {
      expect(frame.children).toEqual(["First piece", "Someday"]);
      expect(frame.empty).toBe(false);
    }
  });

  it("draws no children, and no 'none yet', while no unfiltered list is cached", async () => {
    await seed({
      whole: false,
      saved: { view: "board", filters: { label: "x" }, expandedCards: ["p-1"] },
      query: { params: await labelQuery(), tasks: [labelled(parent), labelled(childDone)] },
    });
    await mountBoard();
    await waitForParentRead();
    expect(card("p-1").querySelector(".task-card-children")).not.toBeNull();
    expect(childTitles("p-1")).toEqual([]);
    expect(host.querySelector(".task-subtask-empty")).toBeNull();
  });

  it("gives the child scopes to open cards on the board, not to cards nobody can see", async () => {
    const gone = ["g-1", "g-2", "g-3", "g-4"];
    await seed({ saved: { view: "board", expandedCards: ["p-1", ...gone] } });
    mount();
    await waitForChildren("First piece", "Someday");
    await called(durable.register, (register) => register.mock.calls.some(([entry]) => entry.queryParams?.parent_task_id === "p-1"));
    const scoped = durable.register.mock.calls.map(([one]) => one.queryParams?.parent_task_id).filter(Boolean);
    expect(scoped).toContain("p-1");
    for (const id of gone) expect(scoped).not.toContain(id);
    expect(childTitles("p-1")).toEqual(["First piece", "Someday"]);
  });

  it("paints its first frame already top-level, even when the cached greeting is slow to read", async () => {
    await seed({ saved: { view: "board" } });
    let release;
    const slow = new Promise((done) => { release = done; });
    vi.doMock("../src/core/taskSubtaskSupport.js", async (actual) => {
      const real = await actual();
      return { ...real, readSubtaskSupport: async (...args) => { await slow; return real.readSubtaskSupport(...args); } };
    });
    vi.resetModules();
    ({ mountTasksPane } = await import("../src/core/trackerTasksPane.js"));
    const frames = watchFrames();
    mount();
    await flush();
    release();
    await waitForCards();
    vi.doUnmock("../src/core/taskSubtaskSupport.js");
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) expect(frame.cards).toEqual(["p-1", "t-4"]);
  });

  it("opens and closes a card in place, keeping the other cards and saving the choice at once", async () => {
    await seed();
    await mountBoard();
    const other = card("t-4");
    const toggle = card("p-1").querySelector("[data-subtasks-toggle]");
    toggle.focus();
    toggle.click();
    await waitForChildren("First piece", "Someday");

    expect(card("t-4")).toBe(other);
    expect(card("p-1").querySelector("[data-subtasks-toggle]")).toBe(toggle);
    expect(document.activeElement).toBe(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(childTitles("p-1")).toEqual(["First piece", "Someday"]);
    await waitForSavedUi((saved) => expect(saved?.expandedCards).toEqual(["p-1"]));

    toggle.click();
    await painted(holds(() => expect(card("p-1").querySelector(".task-card-children")).toBeNull()), host);
    await waitForSavedUi((saved) => expect(saved?.expandedCards).toEqual([]));
    expect(durable.release).toHaveBeenCalled();
  });

  it("shows sub-tasks as cards when asked, and remembers it", async () => {
    await seed();
    await mountBoard();
    expect(showPress().hidden).toBe(false);
    expect(showPress().getAttribute("aria-pressed")).toBe("false");

    showPress().click();
    await painted(holds(() => expect(cards().sort()).toEqual(["c-2", "c-3", "p-1", "t-4"])), host);
    expect(showPress().getAttribute("aria-pressed")).toBe("true");
    await waitForSavedUi((saved) => expect(saved?.showSubtasks).toBe(true));
  });

  it("draws the List top-level too", async () => {
    await seed({ saved: { view: "list" } });
    mount();
    await painted((root) => root.querySelector(".task-title"), host);
    const rows = [...host.querySelectorAll(".task-title")].map((one) => one.textContent);
    expect(rows.sort()).toEqual(["A loose task", "The ask"]);
  });

  it("keeps an arrow on the disclosure from moving the card", async () => {
    await seed();
    await mountBoard();
    const toggle = card("p-1").querySelector("[data-subtasks-toggle]");
    const pressed = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
    toggle.dispatchEvent(pressed);
    expect(pressed.defaultPrevented).toBe(false);
  });
});

describe("a bridge that does not list sub-tasks", () => {
  it("keeps today's flat board: every task a card, no progress, no toggle", async () => {
    await seed({ support: false, saved: { view: "board", expandedCards: ["p-1"] } });
    await mountBoard();
    expect(cards().sort()).toEqual(["c-2", "c-3", "p-1", "t-4"]);
    expect(host.querySelector(".task-card-subtasks")).toBeNull();
    expect(showPress().hidden).toBe(true);
    expect(durable.register).not.toHaveBeenCalledWith(expect.objectContaining({ queryParams: childParams }));
  });
});

it("repaints all three progress rows from cached summaries with no related task records", async () => {
  const state = (status, blocked) => ({ status, blocked });
  const main = { ...labelled(parent), progress: {
    subtasks: { done: 1, total: 2, states: [state("done"), state("in_progress")] },
    dependents: { done: 1, total: 4, states: [state("open", "this"), state("open", "other"), state("done"), state("in_progress")] },
    blockers: { done: 1, total: 3, states: [state("done"), state("in_progress"), state("open")] },
  } };
  await seed({ catalogue: [main], saved: { view: "board", filters: { label: "x" } },
    query: { params: await labelQuery(), tasks: [main] } });
  await mountBoard();

  const rows = () => [...card(main.id).querySelectorAll("[data-progress-kind]")];
  const states = (row) => [...row.querySelectorAll("[data-progress-state]")].map((dash) => dash.dataset.progressState);
  expect(rows().map((row) => row.dataset.progressKind)).toEqual(["subtasks", "dependents", "blockers"]);
  expect(rows().map(states)).toEqual([
    ["done", "in-progress"], ["done", "in-progress", "blocked-here", "blocked-elsewhere"], ["done", "in-progress", "incomplete"],
  ]);

  const next = { ...main, progress: { ...main.progress, dependents: { ...main.progress.dependents,
    states: [state("open", "this"), state("open", "this"), state("done"), state("in_progress")],
  } } };
  await cache.writeCached(trackerCache.tasksAddress("dev-1", "proj-1"), trackerCache.tasksRecord([next], columns(), 201));
  await flush();
  expect(states(rows()[1])).toEqual(["done", "in-progress", "blocked-here", "blocked-here"]);
});
