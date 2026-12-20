/** @vitest-environment jsdom */
// A real bridge greeting enables automatic read marks on a cached task page;
// the switch itself paints before that greeting arrives (#182).
//
// The shell agent found this hole in their half and it was in mine too, in
// both halves:
//
//   test/trackerWatch.test.js mocks `bridgeApiVersion` wholesale, so it proves
//   the COMPARISON and nothing about the wiring — a renamed export, a greeting
//   that never reaches the store, or a version read off the wrong key would
//   all leave it green. That is exactly the break I hit when this module still
//   exported `carriesWatch` and the shell's call sites imported
//   `carriesWatching`: my own suite said nothing, and only their call sites
//   failed.
//
//   test/taskWatchDom.test.js drives the read-mark gate by mocking THIS module,
//   so it cannot prove that a real greeting reaches the mounted page.
//
// Nothing is mocked here but the reconnect watcher: a real greeting goes into
// the real store and the real page stays mounted on top.
//
// Since ea3de439 the gate is a capability rather than a version compare, and
// since API 2.0.0 a capability is a name in the greeting's `capabilities`
// list and nothing else: no minor stands in for it, and the old
// `tasks: { watching }` boolean is not read. The case that states the old
// boolean against the list is the only one that can tell a flag read where the
// bridge writes it from a flag read somewhere else.

import { mockTaskViewport, useTaskViewport } from "./taskViewportFixture.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { columns, comment, task as wireTask } from "./trackerWireFixture.js";
import { painted } from "./waits.js";
const task = (over = {}) => wireTask({ project_id: "proj-1", ...over });

vi.mock("../src/core/deviceReconnect.js", () => ({
  deviceSession: () => null,
  deviceWatch: () => ({ away: () => false, reconnecting: () => false, moved: () => () => {} }),
}));

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const { bridgeApiVersion, greetBridge, resetChangeEvents } = await import("../src/core/changeEvents.js");
const { carriesWatching } = await import("../src/core/trackerWatch.js");
const { mountTaskPage } = await import("../src/core/trackerTaskPage.js");
const { taskRecord, writeTaskRecord, writeTasksRecord } = await import("../src/core/trackerCache.js");
const { wipeCache } = await import("../src/core/localCache.js");

/** The capabilities a bridge that carries watching names, and one that does not. */
const WATCHING = ["tasks.watching"];
const NO_WATCHING = [];

/** One machine saying what it is, through the real greeting path.
 *
 *  `capabilities` is the list the greeting names; `states` is the old
 *  `tasks: { watching }` boolean, which a 2.x greeting may still carry but the
 *  adapter must not read. */
const greet = (capabilities, { deviceId = "dev-1", states } = {}) =>
  greetBridge(
    async () => ({
      push_events: true,
      api_version: "3.24.0",
      capabilities,
      ...(states === undefined ? {} : { tasks: { watching: states } }),
    }),
    { deviceId },
  );

let host, call, page;
const answer = () => ({
  task: task({ id: "task-1", number: 65, watched: false, trackers: ["agent-1"] }),
  timeline: [comment({ id: "tc-1", created_at: "2026-09-21T10:01:00Z", body: "The first word." })],
});

function mountPage(deviceId) {
  page = mountTaskPage(host, {
    projectId: "proj-1", deviceId, projectKey: `${deviceId}|proj-1`, taskId: "task-1",
    callRpc: call,
    catalog: () => ({ providers: [] }),
    refreshCatalog: async () => ({ providers: [] }),
    feed: () => ({ workspaces: [], items: [], projects: [] }),
    navigate: vi.fn(),
  });
}

function detailPainted(commentId = "tc-1") {
  // The identity preview has a title but only the full record supplies comments.
  return painted((root) => root.querySelector(`.task-timeline [data-comment-id="${commentId}"]`), host);
}

async function mount({ deviceId = "dev-1", commentId } = {}) {
  mountPage(deviceId);
  await detailPainted(commentId);
}

const listed = (method) => call.mock.calls.filter(([name]) => name === method);
async function waitForRpc(method) {
  await vi.waitFor(() => expect(listed(method).length, method).toBeGreaterThan(0), { timeout: 3000 });
  const matches = listed(method);
  expect(matches).toHaveLength(1);
  return matches[0][1];
}

beforeEach(async () => {
  mockTaskViewport();
  resetChangeEvents();
  await wipeCache();
  document.body.innerHTML = '<div id="pane"></div>';
  host = document.querySelector("#pane");
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  useTaskViewport(host);
  await writeTasksRecord("dev-1", "proj-1", { tasks: [], columns: columns() });
  await writeTasksRecord("dev-old", "proj-1", { tasks: [], columns: columns() });
  call = vi.fn(async (method) => (method === "tasks.get" ? answer() : {}));
});

afterEach(() => {
  page?.dispose();
  resetChangeEvents();
  vi.restoreAllMocks();
});

describe("the gate, asked of a bridge that actually greeted", () => {
  it("offers watching to a machine whose greeting names tasks.watching", async () => {
    await greet(WATCHING);
    expect(bridgeApiVersion("dev-1")).toBe("3.24.0");
    expect(carriesWatching("dev-1")).toBe(true);
  });

  it("refuses a machine whose greeting does not name it", async () => {
    await greet(NO_WATCHING);
    expect(carriesWatching("dev-1")).toBe(false);
  });

  // Not a mocked null: "0.0.0" is what a machine really reads as before it has
  // ever been greeted, which is the state every one of them starts in.
  it("refuses a machine that has never greeted at all", () => {
    expect(bridgeApiVersion("dev-1")).toBe("0.0.0");
    expect(carriesWatching("dev-1")).toBe(false);
  });

  // The case that tells a flag read where the bridge writes it from one read
  // elsewhere: the old boolean says the opposite of the list, and only the
  // list may answer. Under the wrong key this case is the one that fails, and
  // every other case on this page passes either way.
  it("reads the capabilities list over the old tasks.watching flag, in both directions", async () => {
    await greet(WATCHING, { states: false });
    expect(carriesWatching("dev-1")).toBe(true);

    await greet(NO_WATCHING, { deviceId: "dev-stated", states: true });
    expect(carriesWatching("dev-stated")).toBe(false);
  });

  // A phone is paired to more than one machine. The answer is per machine, or
  // the switch appears on a bridge that cannot serve it.
  it("answers per machine when two are paired at once", async () => {
    await greet(WATCHING, { deviceId: "dev-new" });
    await greet(NO_WATCHING, { deviceId: "dev-old" });
    expect([carriesWatching("dev-new"), carriesWatching("dev-old")]).toEqual([true, false]);
  });
});

describe("the page, on top of that gate", () => {
  it("shows cached identity before detail enables the watch switch and read-through", async () => {
    await greet(WATCHING);
    const cached = answer();
    await writeTasksRecord("dev-1", "proj-1", { tasks: [cached.task], columns: columns() });
    const detail = Promise.withResolvers();
    call.mockImplementation(async (method) => (method === "tasks.get" ? detail.promise : {}));

    mountPage("dev-1");
    try {
      const title = await painted((root) => root.querySelector(".task-page-title"), host);
      await waitForRpc("tasks.get");
      expect(title.textContent).toBe(cached.task.title);
      expect(host.querySelector(".task-timeline")).toBeNull();
      expect(host.querySelector("#task-comment")).toBeNull();
      expect(host.querySelector(".rail-watch")).toBeNull();
      expect(listed("tasks.read_through")).toHaveLength(0);
    } finally {
      detail.resolve(cached);
    }

    await detailPainted();
    expect(host.querySelector(".task-page-title").textContent).toBe(cached.task.title);
    expect(host.querySelector("#task-comment")).not.toBeNull();
    expect(host.querySelector(".rail-watch")?.getAttribute("aria-pressed")).toBe("false");
    expect(await waitForRpc("tasks.read_through")).toEqual({ task_id: "task-1", event_id: "tc-1" });
  });

  it("draws a switch from the task record but marks nothing read before watching is announced", async () => {
    await greet(NO_WATCHING);
    await mount();
    expect(host.querySelector(".rail-watch")?.getAttribute("aria-pressed")).toBe("false");
    expect(listed("tasks.read_through")).toHaveLength(0);
  });

  it("keeps a cold page and its composer mounted as the greeting enables read-through", async () => {
    const cached = answer();
    await writeTaskRecord("dev-1", "proj-1", "task-1", taskRecord(cached.task, cached.timeline));
    call.mockImplementation(async (method) => (method === "tasks.get" ? new Promise(() => {}) : {}));
    await mount();
    const field = host.querySelector("#task-comment");
    field.focus();
    expect(host.querySelector(".rail-watch")?.getAttribute("aria-pressed")).toBe("false");
    expect(host.querySelector(".composer-attach")).not.toBeNull();
    expect(listed("tasks.read_through")).toHaveLength(0);
    // The cached frame can paint before the read has acquired its task lock
    // and cache snapshot. Await the request itself before testing the greeting.
    await waitForRpc("tasks.get");

    await greet(WATCHING);
    await waitForRpc("tasks.read_through");
    expect(listed("tasks.read_through")[0][1]).toEqual({ task_id: "task-1", event_id: "tc-1" });
    expect(host.querySelector("#task-comment")).toBe(field);
    expect(document.activeElement).toBe(field);
    host.querySelector(".rail-watch").click();
    await waitForRpc("tasks.watch");
  });

  it("keeps a cached unread divider and caret through greeting and re-greeting", async () => {
    const timeline = [
      comment({ id: "tc-1", body: "Already read" }),
      comment({ id: "tc-2", author: { kind: "agent", agent_id: "agent-1" }, body: "New reply" }),
    ];
    const cached = task({ id: "task-1", watched: true, read_through: "tc-1" });
    await writeTaskRecord("dev-1", "proj-1", "task-1", taskRecord(cached, timeline));
    call.mockImplementation(async (method) => (
      method === "tasks.get" || method === "tasks.read_through" ? new Promise(() => {}) : {}
    ));
    await mount();
    const divider = host.querySelector(".task-unread-line");
    const pill = host.querySelector(".timeline-edge-pill");
    const field = host.querySelector("#task-comment");
    expect(divider).not.toBeNull();
    expect(pill).not.toBeNull();
    expect(listed("tasks.read_through")).toHaveLength(0);
    field.value = "Draft stays";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.focus();
    field.setSelectionRange(5, 5);

    await greet(WATCHING);
    await waitForRpc("tasks.read_through");
    await greet(NO_WATCHING);
    expect(host.querySelector(".task-unread-line")).toBe(divider);
    expect(host.querySelector(".timeline-edge-pill")).toBe(pill);
    expect(host.querySelector("#task-comment")).toBe(field);
    expect(field.value).toBe("Draft stays");
    expect(field.selectionStart).toBe(5);
    expect(document.activeElement).toBe(field);
    expect(listed("tasks.read_through")).toHaveLength(1);
  });

  it("shows a watched cached task's unread reply even without a read mark or greeting", async () => {
    const cached = task({ id: "task-1", watched: true });
    const timeline = [comment({ id: "tc-2", author: { kind: "agent", agent_id: "agent-1" } })];
    await writeTaskRecord("dev-1", "proj-1", "task-1", taskRecord(cached, timeline));
    call.mockImplementation(async (method) => (method === "tasks.get" ? new Promise(() => {}) : {}));
    await mount({ commentId: "tc-2" });
    expect(host.querySelector(".task-unread-line")).not.toBeNull();
    expect(listed("tasks.read_through")).toHaveLength(0);
  });

  it("ignores another device's greeting while a cached page is open", async () => {
    await writeTaskRecord("dev-1", "proj-1", "task-1", taskRecord(answer().task, answer().timeline));
    call.mockImplementation(async (method) => (method === "tasks.get" ? new Promise(() => {}) : {}));
    await mount();
    await greet(WATCHING, { deviceId: "dev-2" });
    expect(listed("tasks.read_through")).toHaveLength(0);
    await greet(WATCHING);
    await waitForRpc("tasks.read_through");
  });

  it("does not react to a greeting after the page is disposed", async () => {
    await writeTaskRecord("dev-1", "proj-1", "task-1", taskRecord(answer().task, answer().timeline));
    call.mockImplementation(async (method) => (method === "tasks.get" ? new Promise(() => {}) : {}));
    await mount();
    const button = host.querySelector(".rail-watch");
    page.dispose();
    await greet(WATCHING);
    expect(host.querySelector(".rail-watch")).toBe(button);
    expect(listed("tasks.read_through")).toHaveLength(0);
  });

  it("draws the switch and marks its read once the machine carries it", async () => {
    await greet(WATCHING);
    await mount();
    expect(host.querySelector(".rail-watch")).not.toBeNull();
    expect(await waitForRpc("tasks.read_through")).toEqual({ task_id: "task-1", event_id: "tc-1" });
  });

  it("and presses through to the verb itself", async () => {
    await greet(WATCHING);
    await mount();
    host.querySelector(".rail-watch").click();
    expect(await waitForRpc("tasks.watch")).toEqual({ task_id: "task-1" });
  });

  it("offers the switch without starting read-through for an unsupported greeting", async () => {
    await greet(NO_WATCHING, { states: true });
    await mount();
    expect(host.querySelector(".rail-watch")).not.toBeNull();
    expect(listed("tasks.read_through")).toHaveLength(0);
  });

  // The same page mounted against the one of two paired machines without it.
  it("keeps read-through off on the machine that does not name watching", async () => {
    await greet(WATCHING);
    await greet(NO_WATCHING, { deviceId: "dev-old" });
    await mount({ deviceId: "dev-old" });
    expect(host.querySelector(".rail-watch")).not.toBeNull();
    expect(listed("tasks.read_through")).toHaveLength(0);
  });
});
