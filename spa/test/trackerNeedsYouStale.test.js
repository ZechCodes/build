/** @vitest-environment jsdom */
// #119: a task the background pass has pulled as Done must leave the
// dashboard and an open search even after the pane’s own answer has loaded.
// Real pane, real cache, real change watcher; the wire (`callRpc`) and the
// machine's reachability are the only stand-ins.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { columns, task } from "./trackerWireFixture.js";

vi.mock("../src/core/deviceReconnect.js", () => ({
  deviceSession: () => null,
  deviceWatch: () => ({ away: () => false, reconnecting: () => false, moved: () => () => {} }),
}));

const DEVICE = "dev-119";
const PROJECT = "proj-1";
const reviewing = task({ id: "task-101", number: 101, title: "Wire 1.14.0", status: "in_review", updated_at: "2026-09-23T21:00:00Z" });
const moved = { ...reviewing, status: "done", updated_at: "2026-09-23T21:25:59Z" };

let host, pane, answer, seededAt, trackerCache, mountTasksPane, resetChangeEvents;

const resultTitles = () => [...host.querySelectorAll(".task-row .task-title")]
  .map((one) => one.textContent);
const dashboardNeedsYouCount = () =>
  host.querySelector('[data-dashboard-tab="needsYou"] .task-dashboard-count')?.textContent;
const dashboardTitles = () => [...host.querySelectorAll(".task-dashboard-title")].map((one) => one.textContent);

/** What each view says about #101 while it still needs the reader. */
const VIEWS = {
  search: {
    shows: () => expect(resultTitles()).toEqual(["Wire 1.14.0"]),
    cleared: () => {
      expect(resultTitles()).toEqual([]);
      expect(host.querySelector(".task-empty")).toBeTruthy();
    },
  },
  dashboard: {
    shows: () => {
      expect(dashboardNeedsYouCount()).toBe("1");
      expect(dashboardTitles()).toEqual(["Wire 1.14.0"]);
    },
    cleared: () => {
      expect(dashboardNeedsYouCount()).toBe("0");
      expect(dashboardTitles()).toEqual([]);
    },
  },
};

const WAIT = { timeout: 5000 };

/** The mount's own read is done writing. An unnarrowed answer (the
 *  Dashboard's) is also written as the whole list, and a pull that lands
 *  before that write would be overwritten by the older answer. */
const mountReadSettled = (view) => vi.waitFor(async () => {
  if (view === "search") return;
  expect(await trackerCache.tasksRecordAt(DEVICE, PROJECT)).toBeGreaterThan(seededAt);
}, WAIT);

const mount = async (view) => {
  if (view === "search") {
    const { uiAddress, updateUiState } = await import("../src/core/localUiState.js");
    const address = uiAddress({ deviceId: DEVICE, entityId: PROJECT, view: `tasks:${DEVICE}|${PROJECT}`, kind: "filters" });
    await updateUiState(address, () => ({ filters: { status: "in_review" } }));
  }
  pane = mountTasksPane(host, {
    deviceId: DEVICE,
    projectId: PROJECT,
    projectName: "Build",
    projectKey: `${DEVICE}|${PROJECT}`,
    callRpc: (method) => (method === "tasks.list" ? answer() : new Promise(() => {})),
    catalog: () => ({ providers: [] }),
    feed: () => ({ items: [], workspaces: [] }),
  });
};

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = '<div id="tasks"></div>';
  host = document.querySelector("#tasks");
  trackerCache = await import("../src/core/trackerCache.js");
  ({ mountTasksPane } = await import("../src/core/trackerTasksPane.js"));
  ({ resetChangeEvents } = await import("../src/core/changeEvents.js"));
  await trackerCache.writeTasksRecord(DEVICE, PROJECT, trackerCache.tasksRecord([reviewing], columns()));
  seededAt = await trackerCache.tasksRecordAt(DEVICE, PROJECT);
  answer = async () => ({ tasks: [reviewing] });
});

afterEach(() => {
  pane?.dispose();
  resetChangeEvents();
});

describe.each(Object.keys(VIEWS))("the %s", (view) => {
  it("drops a task the next whole-list pull says is Done", async () => {
    await mount(view);
    await vi.waitFor(VIEWS[view].shows, WAIT);
    await mountReadSettled(view);

    // The wire goes quiet: nothing this pane asks is answered from here on,
    // so only the cache can carry the move.
    answer = () => new Promise(() => {});
    // The background pass (core/cacheSync.js readTasks) pulls the whole list.
    await trackerCache.writeTasksRecord(DEVICE, PROJECT, trackerCache.tasksRecord([moved], columns()));

    await vi.waitFor(VIEWS[view].cleared, WAIT);
  });
});
