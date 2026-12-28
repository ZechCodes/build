/** @vitest-environment jsdom */
// #129: the Tasks tab picks between the whole list and its own filtered
// answer by when the bridge was ASKED for each, not by when each reached the
// browser. The background pass's whole-list read is large, so one asked
// before the tab's small filtered read can land after it — and it is still
// the older news. Real pane and cache; the wire is the only stand-in.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { columns, task } from "./trackerWireFixture.js";

vi.mock("../src/core/changeEvents.js", () => ({
  bridgeCapabilities: () => ({ changes: { subscriptions: true, kinds: ["tasks"] }, tasks: {} }),
  watchChanges: () => ({ dispose: () => {} }),
}));
vi.mock("../src/core/deviceReconnect.js", () => ({
  deviceSession: () => null,
  deviceWatch: () => ({ away: () => false, reconnecting: () => false, moved: () => () => {} }),
}));

const DEVICE = "dev-129";
const PROJECT = "proj-1";
const reviewing = task({ id: "task-101", number: 101, title: "Wire 1.14.0", status: "in_review" });
const moved = { ...reviewing, status: "done" };
// Only the whole list names this one, so its label in the menus says the tab
// has taken that list in.
const onlyInTheWholeList = task({ id: "task-102", number: 102, title: "Menus", labels: ["whole-list"] });

let host, pane, answers, trackerCache, nextTaskRead;

const resultTitles = () => [...host.querySelectorAll(".task-row .task-title")]
  .map((one) => one.textContent);
const labelsOffered = () => {
  const menu = host.querySelector('[data-filter-menu="label"]');
  const press = menu.querySelector(".fmenu-press");
  if (press.getAttribute("aria-expanded") !== "true") press.click();
  return [...menu.querySelectorAll(".fmenu-row")].map((one) => one.dataset.value);
};
/** The background pass's whole list, asked as read `asked`, landing now. */
const wholeListLands = (tasks, asked) =>
  trackerCache.writeTasksRecord(DEVICE, PROJECT, trackerCache.tasksRecord(tasks, columns(), asked));

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  answers = [];
  document.body.innerHTML = '<div id="tasks"></div>';
  host = document.querySelector("#tasks");
  trackerCache = await import("../src/core/trackerCache.js");
  ({ nextTaskRead } = await import("../src/core/taskReadOrder.js"));
  await trackerCache.writeTasksRecord(DEVICE, PROJECT, trackerCache.tasksRecord([reviewing], columns()));
});

afterEach(() => {
  vi.restoreAllMocks();
  pane?.dispose();
});

// A status-only search reads its own cache record alongside the whole list.
async function mount() {
  const { uiAddress, updateUiState } = await import("../src/core/localUiState.js");
  const address = uiAddress({ deviceId: DEVICE, entityId: PROJECT, view: `tasks:${DEVICE}|${PROJECT}`, kind: "filters" });
  await updateUiState(address, () => ({ filters: { status: "in_review" } }));
  const { mountTasksPane } = await import("../src/core/trackerTasksPane.js");
  pane = mountTasksPane(host, {
    deviceId: DEVICE,
    projectId: PROJECT,
    projectName: "Build",
    projectKey: `${DEVICE}|${PROJECT}`,
    callRpc: (method) => (method === "tasks.list" ? new Promise((resolve) => answers.push(resolve)) : new Promise(() => {})),
    catalog: () => ({ providers: [] }),
    feed: () => ({ items: [], workspaces: [] }),
  });
  await vi.waitFor(() => expect(answers).toHaveLength(1));
  await vi.waitFor(() => expect(resultTitles()).toEqual(["Wire 1.14.0"]));
}

it("keeps its filtered answer over a whole list asked before it that lands after it", async () => {
  const wholeAsked = await nextTaskRead(); // the background pass asks first
  await mount(); // then the tab asks
  answers[0]({ tasks: [moved] });
  await vi.waitFor(() => expect(resultTitles()).toEqual([]));

  await wholeListLands([reviewing, onlyInTheWholeList], wholeAsked);

  await vi.waitFor(() => expect(labelsOffered()).toContain("whole-list"));
  expect(resultTitles()).toEqual([]);
});

it("takes a whole list asked after its filtered answer", async () => {
  await mount();
  answers[0]({ tasks: [reviewing] });
  await vi.waitFor(() => expect(resultTitles()).toEqual(["Wire 1.14.0"]));

  await wholeListLands([moved, onlyInTheWholeList], await nextTaskRead());

  await vi.waitFor(() => expect(resultTitles()).toEqual([]));
});

it("takes a newer cached move over a pending search on a clock that does not move", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  await mount();
  await wholeListLands([moved], await nextTaskRead());
  await vi.waitFor(() => expect(resultTitles()).toEqual([]));

  const publication = vi.spyOn(trackerCache, "writeTaskListRecords");
  answers[0]({ tasks: [reviewing] });
  await vi.waitFor(() => expect(publication).toHaveBeenCalled());
  await publication.mock.results[0].value;
  expect(resultTitles()).toEqual([]);
});
