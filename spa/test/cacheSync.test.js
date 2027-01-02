// @vitest-environment jsdom
// The ordered sync: the one read of the wire this client makes.
//
// A pass is bounded and in a fixed order — the lists, then the workspace the
// reader is standing in, then the rest — and everything past the lists is
// either a small whole shape or a cursored delta. Nothing here is a timer, and
// nothing here reads a conversation or a commit list whole when the cache
// already holds part of it.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { called, passesSettled } from "./waits.js";
import { task as trackerTask } from "./trackerWireFixture.js";
import { deviceRecords, projectOwnerRecords } from "./fixtures/deviceSync.js";
import { gitFact, pushedHead } from "./fixtures/gitPush.js";
import { capabilitiesOf } from "../src/core/bridgeApi/v1/index.js";
import { detailedWorkerRosterGreeting, strictWorkerRosterGreeting } from "./projectWorkerSurfaceGreetings.js";

const ago = (hours) => new Date(Date.now() - hours * 3600 * 1000).toISOString();

const branchItem = (over = {}) => ({
  kind: "branch",
  project_id: "p1",
  branch: "build/login",
  state: "building",
  anchor: ago(3),
  last_activity: ago(1),
  worktree_id: "wt-1",
  run_id: "run-1",
  task_id: null,
  agents: [],
  ...over,
});

/** A project's own conversation, as the board carries it: an ordinary row over
 *  the scratch checkout the bridge cut for it, whose agent is a project agent.
 *  Quiet for days, which is the ordinary state of a project agent — nobody
 *  talks to one every day. */
const projectRow = (over = {}) =>
  branchItem({
    branch: "build",
    run_id: "run-proj",
    worktree_id: "wt-proj",
    state: "review",
    anchor: ago(80),
    last_activity: ago(80),
    agents: [{ id: "project-01M2" }],
    ...over,
  });

/** The `project.list` row that names it. `entity_id` is the conversation the
 *  project holds — null for a project nobody has talked to yet. */
const projectList = { project_id: "p1", name: "build", entity_id: "run-proj", run_id: "run-proj" };

/** The one bridge this file's device answers through. */
const bridge = { call: null };

/** Where the reader is standing. The routed workspace leads every pass and is
 *  the only one read in front of the foreground. */
const App = { route: { name: "inbox" }, devices: [{ id: "dev-1" }] };
vi.mock("../src/appState.js", async () => ({ App: (await import("../src/app.js")).App }));
vi.mock("../src/app.js", () => ({ App }));

let registeredWatchers = [];
let inboxDatesSupported = false;
let projectWorkersSupported = false;
let projectWorkerSurfacesSupported = false;
let scopedSupported = false;
let deviceScopedSupported = false;
let deviceWireVersion = "3.34.0";
const subscriptionHeldListeners = new Set();
vi.mock("../src/core/changeEvents.js", () => ({
  onBridgeGreeted: () => () => {},
  bridgeApiVersion: () => deviceWireVersion,
  // The greeting says which kinds a bridge carries; a stand-in that
  // answers none would have the sync layer ask for none of the new ones.
  bridgeCapabilities: () => ({ inbox: { messageFacts: inboxDatesSupported }, sync: { device: deviceScopedSupported, projectTasks: scopedSupported, task: scopedSupported }, agents: { projectWorkers: projectWorkersSupported, projectWorkerSurfaces: projectWorkerSurfacesSupported }, changes: { subscriptions: true, kinds: ["state", "thread", "git", "files", "terminals", "tasks"] } }),
  // A stand-in bridge holds whatever it is asked to at once
  // (test/cacheSyncDelivery.test.js drives the real one).
  subscriptionsSettledFor: async () => {},
  onSubscriptionHeld: (fn) => {
    subscriptionHeldListeners.add(fn);
    return () => subscriptionHeldListeners.delete(fn);
  },
  watchChanges: (registration) => {
    const watcher = { ...registration, disposed: false };
    registeredWatchers.push(watcher);
    return {
      dispose: () => {
        watcher.disposed = true;
      },
    };
  },
}));

const contexts = new Map();
const stateListeners = new Set();
vi.mock("../src/core/deviceContexts.js", () => ({
  deviceContextIdentity: (deviceId) => deviceId,
  captureDeviceGreeting: (context) => scopedSupported || deviceScopedSupported ? { epoch: "scoped-epoch",
    capabilities: { sync: { device: deviceScopedSupported, projectTasks: scopedSupported, task: scopedSupported } }, current: () => contexts.get(context.deviceId) === context } : null,
  contextFor: (deviceId) => contexts.get(deviceId) || null,
  liveContexts: () => [...contexts.values()],
  onDeviceStateChanged: (fn) => {
    stateListeners.add(fn);
    return () => stateListeners.delete(fn);
  },
}));

const registerDevice = (deviceId, call = (...args) => bridge.call(...args)) => {
  const context = {
    deviceId,
    rpc: call,
    session: { device: deviceId },
    greeted: Promise.resolve(),
    cacheScope: { deviceId, active: () => true },
    active: () => contexts.get(deviceId) === context,
  };
  contexts.set(deviceId, context);
  return context;
};

let cache, sync;

/** What the board answers with, per case. */
let board = [];

/** Whatever a case wants said instead of the shapes below. */
let script = {};

const ANSWERS = {
  "board.list": () => ({ items: board }),
  "project.list": () => ({ projects: [{ project_id: "p1", name: "build" }] }),
  "workspace.list": () => ({ workspaces: [] }),
  "git.status": () => ({ head: "abc", status_key: "key-1", files: [] }),
  "git.log": () => ({ commits: [{ hash: "c1" }], newest: "c1", reset: false }),
  "git.unpushed": () => ({ base: { label: "origin/main" }, commits: [], diff_key: "d1" }),
  "git.show": (params) => ({ hash: params.hash, patch: "diff --git", truncated: false }),
  "term.list": () => ({ terminals: [] }),
  "fs.tree": (params) => ({ path: params.path, entries: [] }),
  "thread.page": () => ({ items: [], has_more: false }),
  "tasks.list": () => ({ tasks: [] }),
  "tasks.columns": () => ({ project_id: "p1", columns: [{ id: "backlog", name: "Backlog" }] }),
  "run.diff": () => ({ patch: "the whole diff", diff_key: "d1" }),
  "worktree.diff": () => ({ patch: "the whole diff", diff_key: "d1" }),
};

const answer = (method, params) => (script[method] || ANSWERS[method] || (() => ({})))(params || {});

/** Run every queued turn until the wire goes quiet. A pass is a chain of RPCs
 *  and IndexedDB transactions, each settling on its own macrotask. */
const settle = async () => {
  let before = -1;
  while (before !== bridge.call.mock.calls.length) {
    before = bridge.call.mock.calls.length;
    for (let turn = 0; turn < 12; turn += 1) await new Promise((done) => setTimeout(done, 0));
  }
};

/** One device comes up, is synced, and the wire falls quiet. */
const boot = async (items, route = { name: "inbox" }) => {
  board = items;
  App.route = route;
  sync.startCacheSync();
  await settle();
};

const calls = (method) => bridge.call.mock.calls.filter(([name]) => name === method);
const paramsOf = (method) => calls(method).map(([, params]) => params);
const read = (entityId, kind, sub = "") => cache.readCached({ deviceId: "dev-1", entityId, kind, sub });
const firstPassSettled = async () => {
  await called(bridge.call, () => calls("board.list").length > 0);
  await passesSettled(sync, "dev-1");
};

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  delete globalThis.navigator?.locks;
  registeredWatchers = [];
  inboxDatesSupported = false;
  projectWorkersSupported = false;
  projectWorkerSurfacesSupported = false;
  scopedSupported = false;
  deviceScopedSupported = false;
  deviceWireVersion = "3.34.0";
  subscriptionHeldListeners.clear();
  stateListeners.clear();
  contexts.clear();
  board = [];
  script = {};
  App.route = { name: "inbox" };
  registerDevice("dev-1");
  bridge.call = vi.fn(async (method, params) => answer(method, params));
  cache = await import("../src/core/localCache.js");
  sync = await import("../src/core/cacheSync.js");
});

afterEach(() => {
  sync.stopCacheSync();
  delete globalThis.requestIdleCallback;
});

describe("the order a pass reads in", () => {
  const two = [
    branchItem(),
    branchItem({ branch: "build/search", run_id: "run-2", worktree_id: "wt-2" }),
  ];
  const routeTo = (branch) => ({ name: "branch", deviceId: "dev-1", projectId: "p1", branch });
  // These cases read the order of a whole pass, so they wait for the pass to
  // finish rather than for the wire to go quiet: a read slower than the quiet
  // window would end the case halfway, and the rest of its pass would land in
  // the next case's calls.
  const boot = async (items, route = { name: "inbox" }) => {
    board = items;
    App.route = route;
    sync.startCacheSync();
    await passesSettled(sync, "dev-1");
  };

  it("reads the three lists before it reads any workspace", async () => {
    await boot(two);
    const order = bridge.call.mock.calls.map(([method]) => method);
    const lists = ["board.list", "project.list", "workspace.list"];
    expect(order.slice(0, 3).sort()).toEqual([...lists].sort());
    expect(order.slice(3).some((method) => lists.includes(method))).toBe(false);
  });

  it("reads the routed workspace's shapes before the other's", async () => {
    await boot(two, routeTo("build/search"));
    const entities = bridge.call.mock.calls
      .map(([, params]) => params?.run_id)
      .filter(Boolean);
    expect(entities[0]).toBe("run-2");
    expect(entities.lastIndexOf("run-2")).toBeLessThan(entities.indexOf("run-1"));
  });

  it("still reads the other workspace after a routed one that answers slowly", async () => {
    // The routed read answers only when the case says so. Nothing else is
    // asked while it is out, so the wire can go quiet with the pass half done:
    // boot waits for the pass itself, however long the answer takes.
    let answerRouted;
    const routedAnswered = new Promise((resolve) => { answerRouted = resolve; });
    script["git.status"] = async (params) => {
      if (params.run_id === "run-2") await routedAnswered;
      return ANSWERS["git.status"](params);
    };
    const routedStatus = () => paramsOf("git.status").some((params) => params.run_id === "run-2");
    const booted = boot(two, routeTo("build/search"));
    await called(bridge.call, routedStatus);
    expect(paramsOf("git.status").some((params) => params.run_id === "run-1")).toBe(false);
    expect(sync.passInFlight("dev-1")).not.toBeNull();
    answerRouted();
    await booted;
    expect(paramsOf("git.status").some((params) => params.run_id === "run-1")).toBe(true);
    const entities = bridge.call.mock.calls
      .map(([, params]) => params?.run_id)
      .filter(Boolean);
    expect(entities[0]).toBe("run-2");
    expect(entities.lastIndexOf("run-2")).toBeLessThan(entities.indexOf("run-1"));
  });

  it("reads one workspace's shapes in the order a reader opening it wants them", async () => {
    // #495: the open conversation and first project task page lead optional patch warming.
    // #498: the routed working diff is validated with the foreground checkout.
    script["git.log"] = () => ({ commits: [{ hash: "h1", ahead_of_base: true }], newest: "h1", reset: false });
    await boot([branchItem({ agents: [{ id: "ag-1" }] })], routeTo("build/login"));
    expect(bridge.call.mock.calls.map(([method]) => method).slice(3)).toEqual([
      "thread.page",
      "git.status",
      "fs.tree",
      "term.list",
      "git.log",
      "git.unpushed",
      "run.diff",
      "tasks.columns",
      "tasks.list",
      "git.show",
    ]);
  });

  it("reads the lists and open scope at foreground priority", async () => {
    // #495: the inbox lists and open project's first task page are foreground reads too.
    await boot(two, routeTo("build/search"));
    const ahead = bridge.call.mock.calls
      .filter(([, , envelope]) => envelope?.priority !== "background")
      .map(([, params]) => params?.run_id || "list");
    expect([...new Set(ahead)]).toEqual(["list", "run-2"]);
  });

  it("puts reads after the lists in background when nothing is routed", async () => {
    // #495: the on-screen inbox lists remain foreground even without an open entity.
    await boot(two);
    const ahead = bridge.call.mock.calls.filter(([, , envelope]) => envelope?.priority !== "background");
    expect(ahead.map(([method]) => method)).toEqual(["board.list", "project.list", "workspace.list"]);
  });
});

describe("what a pass writes", () => {
  it("retains thread repair debt through SQL admission expiry and retries on the next pass", async () => {
    const { createSessionRpc, SQL_ADMISSION_TIMEOUT_MS } = await import("../src/core/sessionRpc.js");
    const { transportEpoch } = await import("./transportEpoch.js");
    const listeners = new Set();
    let recovered = false;
    const wire = {
      sent: [],
      onEnvelope: (listener) => listeners.add(listener),
      onClose: () => {},
      send(frame) {
        this.sent.push(frame.payload);
        if (!recovered) return;
        const { id, params } = frame.payload;
        const item = { type: "message", data: { id: params.agent_id, sequence: 1, updated_sequence: 2, body: "fresh" } };
        for (const listener of listeners) listener({ payload: { id, ok: true, result: { items: [item], thread_last_sequence: 2, has_more: false } } });
      },
    };
    const rpc = createSessionRpc({
      transport: { encryptFrame: async ({ frameFields }) => frameFields, decryptEnvelope: async ({ envelope }) => envelope },
      bridgeEpoch: transportEpoch(), sessionId: "opening", sessionKeyB64: "key", deviceId: "dev-1", timeoutMs: 0,
    });
    rpc.rideOn(wire);
    const holders = Array.from({ length: 8 }, () => rpc.call("tasks.get").catch(() => {}));
    const ids = ["run-1", "run-2"];
    board = ids.map((run_id, index) => branchItem({ run_id, worktree_id: `wt-${index}`, agents: [{ id: run_id }] }));
    for (const id of ids) {
      await cache.writeCached({ deviceId: "dev-1", entityId: id, kind: "thread", sub: id }, {
        items: [{ type: "message", data: { id, sequence: 1, body: "cached" } }], deliveredSequence: 2, repairThrough: 2,
      });
    }
    const original = bridge.call.getMockImplementation();
    const failures = [];
    bridge.call.mockImplementation((method, params, options) => method === "thread.page"
      ? rpc.call(method, params, options).catch((error) => { failures.push(error); throw error; })
      : original(method, params, options));
    // Capture only the transport admission clocks; IndexedDB keeps real timers.
    const setTimer = globalThis.setTimeout;
    const deadlines = [];
    const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) => {
      const handle = setTimer(callback, delay, ...args);
      if (delay === SQL_ADMISSION_TIMEOUT_MS) deadlines.push(() => { clearTimeout(handle); callback(...args); });
      return handle;
    });
    try {
      sync.startCacheSync();
      await called(bridge.call, () => calls("thread.page").length === 2);
      expect(deadlines).toHaveLength(2);
      expect(wire.sent).toHaveLength(8);
      for (const expire of deadlines.splice(0)) expire();
      await passesSettled(sync, "dev-1");
      expect(failures).toHaveLength(2);
      expect(failures).toEqual(expect.arrayContaining([expect.objectContaining({ deadline: "admission", uncertain: false, retryable: true })]));
      for (const id of ids) {
        expect((await read(id, "thread", id)).value).toMatchObject({ repairThrough: 2, items: [{ data: { body: "cached" } }] });
      }
      // Both shared slots can serve checkout work after the two SQL waits end.
      expect(paramsOf("git.status").map((params) => params.run_id).sort()).toEqual(ids);
      recovered = true;
      rpc.resetSqlReads();
      await sync.syncDevice("dev-1");
      await passesSettled(sync, "dev-1");
      for (const id of ids) {
        const value = (await read(id, "thread", id)).value;
        expect(value.items[0].data.body).toBe("fresh");
        expect(value.repairThrough).toBeUndefined();
      }
    } finally {
      timers.mockRestore();
      rpc.close();
      await Promise.all(holders);
    }
  });

  it("failed_refresh_retains_rows until a confirmed empty workspace roster arrives", async () => {
    const { cachedFeedView } = await import("../src/core/cachedRows.js");
    const { navigationCatalog, projectWorkspaceInventory } = await import("../src/core/navigationModel.js");
    const inventory = async () => projectWorkspaceInventory(navigationCatalog(await cachedFeedView("dev-1")), "dev-1/p1");
    script["workspace.list"] = () => ({ workspaces: [{ id: "ws-1", project_id: "p1", name: "Navigation", status: "ready" }] });
    sync.startCacheSync();
    await passesSettled(sync, "dev-1");
    const initial = await inventory();
    expect(initial.present).toBe(true);
    expect(initial.workspaces.map((row) => row.key)).toEqual(["dev-1/ws-1"]);
    expect(initial.observedAt).toBe((await read("", "workspaces")).at);

    script["workspace.list"] = () => { throw new Error("workspace roster unavailable"); };
    await sync.syncDevice("dev-1");
    await passesSettled(sync, "dev-1");
    const retained = await inventory();
    expect(calls("workspace.list")).toHaveLength(2);
    expect(retained.present).toBe(true);
    expect(retained.workspaces.map((row) => [row.key, row.name])).toEqual([["dev-1/ws-1", "Navigation"]]);
    expect(retained.observedAt).toBe((await read("", "workspaces")).at);

    script["workspace.list"] = () => ({ workspaces: [] });
    await sync.syncDevice("dev-1");
    await passesSettled(sync, "dev-1");
    expect(calls("workspace.list")).toHaveLength(3);
    expect(await inventory()).toEqual({ present: true, observedAt: (await read("", "workspaces")).at, workspaces: [] });
    expect((await read("", "workspaces")).value).toEqual([]);
  });

  it("writes the three lists and one row per feed item", async () => {
    script["workspace.list"] = () => ({ workspaces: [{ id: "ws-1", project_id: "p1", name: "wire" }] });
    await boot([branchItem()]);
    expect((await read("", "feed")).value.items).toHaveLength(1);
    expect((await read("", "projects")).value[0].id).toBe("p1");
    expect((await read("", "workspaces")).value[0].id).toBe("ws-1");
    expect((await read("run-1", "row")).value.branch).toBe("build/login");
  });

  it("writes the status, the tree root, the tabs, the log and the unpushed commits", async () => {
    script["term.list"] = () => ({ terminals: [{ term_id: "term-1" }] });
    await boot([branchItem()]);
    expect((await read("run-1", "status")).value.status_key).toBe("key-1");
    expect((await read("run-1", "tree", "")).value.entries).toEqual([]);
    expect((await read("run-1", "terminals")).value.tabs).toEqual([{ term_id: "term-1" }]);
    expect((await read("run-1", "log")).value.newest).toBe("c1");
    expect((await read("run-1", "unpushed")).value.diff_key).toBe("d1");
  });

  // The patch is not asked for at all now: the record never held it, and on a
  // phone's relayed path it was most of a megabyte per cold pass.
  it("asks for the unpushed shape without the patch that weighs it", async () => {
    await boot([branchItem()]);
    expect(paramsOf("git.unpushed")).toEqual([{ run_id: "run-1", patch: false }]);
  });

  it("keeps the unpushed commits' patch out of the record it holds them in", async () => {
    script["git.unpushed"] = () => ({ base: {}, commits: [], diff_key: "d1", patch: "megabytes" });
    await boot([branchItem()]);
    expect((await read("run-1", "unpushed")).value.patch).toBeUndefined();
  });

  const unpushedShape = (diff_key = "d1") => ({
    base: { label: "origin/main" }, published: true, diff_key,
    stat: { files_changed: 0, insertions: 0, deletions: 0 }, files: [], file_edited_at: {},
  });

  it("conditionally reads a complete unpushed shape and leaves its unchanged record intact", async () => {
    script["git.unpushed"] = (params) => params.if_diff_key
      ? { unchanged: true, diff_key: params.if_diff_key } : unpushedShape();
    await boot([branchItem()]);
    const before = await read("run-1", "unpushed");
    await sync.syncDevice("dev-1");
    expect(paramsOf("git.unpushed")).toEqual([
      { run_id: "run-1", patch: false },
      { run_id: "run-1", patch: false, if_diff_key: "d1" },
    ]);
    expect(await read("run-1", "unpushed")).toEqual(before);
  });

  it("reads the full shape after a lighter unpushed push even when its key is unchanged", async () => {
    script["git.unpushed"] = () => unpushedShape();
    await boot([branchItem()]);
    await firstPassSettled();
    expect((await read("run-1", "unpushed")).value).toEqual(unpushedShape());
    const summary = { base: { label: "origin/main" }, published: true, commits: [], diff_key: "d1" };
    const background = registeredWatchers.find((watcher) => watcher.id === "s-background" && !watcher.disposed);
    await background.onChanges([{ entity_id: "run-1", git: { unpushed: summary } }]);
    expect((await read("run-1", "unpushed"))?.value).toEqual(summary);
    await sync.syncDevice("dev-1");
    expect(paramsOf("git.unpushed")).toEqual([
      { run_id: "run-1", patch: false }, { run_id: "run-1", patch: false },
    ]);
    expect((await read("run-1", "unpushed")).value).toEqual(unpushedShape());
  });

  it.each(["base", "published", "stat", "files", "file_edited_at", "diff_key"])("reads unpushed metadata without a condition when %s is missing", async (field) => {
    const partial = unpushedShape();
    delete partial[field];
    await cache.writeCached({ deviceId: "dev-1", entityId: "run-1", kind: "unpushed" }, partial);
    await boot([branchItem()]);
    expect(paramsOf("git.unpushed")).toEqual([{ run_id: "run-1", patch: false }]);
  });

  it("conditionally reads complete metadata with no push target and no changed files", async () => {
    const held = { ...unpushedShape(), published: false };
    await cache.writeCached({ deviceId: "dev-1", entityId: "run-1", kind: "unpushed" }, held);
    script["git.unpushed"] = () => ({ unchanged: true, diff_key: "d1" });
    await boot([branchItem()]);
    expect(paramsOf("git.unpushed")).toEqual([{ run_id: "run-1", patch: false, if_diff_key: "d1" }]);
    expect((await read("run-1", "unpushed")).value).toEqual(held);
  });

  it("replaces changed unpushed metadata while continuing to omit its aggregate patch", async () => {
    await cache.writeCached({ deviceId: "dev-1", entityId: "run-1", kind: "unpushed" }, unpushedShape());
    script["git.unpushed"] = () => ({ ...unpushedShape("d2"), patch: "aggregate body" });
    await boot([branchItem()]);
    expect(paramsOf("git.unpushed")).toEqual([{ run_id: "run-1", patch: false, if_diff_key: "d1" }]);
    expect((await read("run-1", "unpushed")).value).toEqual(unpushedShape("d2"));
  });

  it("asks nothing of git for a task, and still lists its shells and its conversations", async () => {
    await boot([{
      kind: "task",
      project_id: "p2",
      task_id: "iss-1",
      state: "plan_review",
      anchor: ago(2),
      last_activity: ago(2),
      agents: [{ id: "ag-1" }],
    }]);
    expect(calls("git.status")).toEqual([]);
    expect(paramsOf("term.list")).toEqual([{ project_id: "p2" }]);
    expect(paramsOf("thread.page")[0]).toMatchObject({ entity_id: "iss-1", agent_id: "ag-1" });
  });
});

describe("the cursors", () => {
  it("reads the log forward from the newest hash it holds", async () => {
    await cache.writeCached({ deviceId: "dev-1", entityId: "run-1", kind: "log" }, { commits: [{ hash: "c0" }], newest: "c0" });
    script["git.log"] = () => ({ commits: [{ hash: "c1" }], newest: "c1", reset: false });
    await boot([branchItem()]);
    expect(paramsOf("git.log")).toEqual([{ run_id: "run-1", since: "c0" }]);
    expect((await read("run-1", "log")).value.commits.map((one) => one.hash)).toEqual(["c1", "c0"]);
  });

  it("keeps how far back the history reaches when a forward page walks nothing", async () => {
    await cache.writeCached(
      { deviceId: "dev-1", entityId: "run-1", kind: "log" },
      { commits: [{ hash: "c0" }], newest: "c0", more: true },
    );
    script["git.log"] = () => ({ commits: [], newest: "c0", more: false, reset: false });
    await boot([branchItem()]);
    const record = (await read("run-1", "log")).value;
    expect(record.commits.map((one) => one.hash)).toEqual(["c0"]);
    // How far back the history reaches is not what a forward page answers: it
    // walked from the cursor to HEAD and never reached the end of the list the
    // record is holding. Losing this is the "Load older commits\u2026" affordance.
    expect(record.more).toBe(true);
  });

  it("takes the answer's own reach where the record's commits are gone", async () => {
    await cache.writeCached(
      { deviceId: "dev-1", entityId: "run-1", kind: "log" },
      { commits: [{ hash: "c0" }], newest: "c0", more: false },
    );
    script["git.log"] = () => ({ commits: [{ hash: "r1" }], newest: "r1", more: true, reset: true });
    await boot([branchItem()]);
    expect((await read("run-1", "log")).value.more).toBe(true);
  });

  it("asks for the latest twenty when it holds no cursor", async () => {
    await boot([branchItem()]);
    expect(paramsOf("git.log")).toEqual([{ run_id: "run-1", limit: sync.LATEST_COMMITS }]);
    expect(sync.LATEST_COMMITS).toBe(20);
  });

  it("replaces the log outright when the answer says the history moved", async () => {
    await cache.writeCached({ deviceId: "dev-1", entityId: "run-1", kind: "log" }, { commits: [{ hash: "c0" }], newest: "c0" });
    script["git.log"] = () => ({ commits: [{ hash: "r1" }], newest: "r1", reset: true });
    await boot([branchItem()]);
    expect((await read("run-1", "log")).value.commits.map((one) => one.hash)).toEqual(["r1"]);
    // `reset` is what one answer said, not something the record goes on being.
    expect((await read("run-1", "log")).value.reset).toBeUndefined();
  });

  it("lets the cursor go when a reset answer carries no commits at all", async () => {
    await cache.writeCached({ deviceId: "dev-1", entityId: "run-1", kind: "log" }, { commits: [{ hash: "c0" }], newest: "c0" });
    script["git.log"] = () => ({ commits: [], reset: true });
    await boot([branchItem()]);
    const record = (await read("run-1", "log")).value;
    expect(record.commits).toEqual([]);
    // Keeping the pre-reset hash would have the next pass ask after a commit
    // this checkout no longer has — which answers `reset` again, for ever.
    expect(record.newest).toBeNull();
  });

  it("reads a conversation forward from the sequence it holds", async () => {
    await cache.writeCached(
      { deviceId: "dev-1", entityId: "run-1", kind: "thread", sub: "ag-1" },
      { items: [{ id: "m-1", data: { sequence: 7 } }], deliveredSequence: 7, olderItemsRemain: true },
    );
    script["thread.page"] = () => ({ items: [{ id: "m-2", data: { sequence: 8 } }], has_more: false });
    await boot([branchItem({ agents: [{ id: "ag-1" }] })]);
    expect(paramsOf("thread.page")).toEqual([
      { entity_id: "run-1", agent_id: "ag-1", after_sequence: 7, limit: sync.LATEST_THREAD_ITEMS },
    ]);
    const record = await read("run-1", "thread", "ag-1");
    expect(record.value.items.map((one) => one.id)).toEqual(["m-1", "m-2"]);
    expect(record.value.deliveredSequence).toBe(8);
    // How far back the window reaches is not what a forward page answers.
    expect(record.value.olderItemsRemain).toBe(true);
  });

  it.each([
    { unread: 200, after: 5000, starts: [5000, 5100], first: 5001 },
    { unread: 0, after: 5200, starts: [100], first: 5101 },
  ])("uses the roster's cross-device cursor with $unread unread", async ({ unread, after, starts, first }) => {
    const item = sequence => ({ type: "message", data: { sequence, role: "agent", body: "Reply" } });
    await cache.writeCached(
      { deviceId: "dev-1", entityId: "run-1", kind: "thread", sub: "ag-1" },
      { items: [item(100)], deliveredSequence: 100 },
    );
    script["thread.page"] = ({ after_sequence: cursor, newest, limit }) => {
      const start = newest ? 5200 - limit : cursor;
      const items = Array.from({ length: limit }, (_, i) => item(start + i + 1));
      return { items, has_more: 5200 - cursor > limit, thread_last_sequence: 5200 };
    };
    await boot([branchItem({ agents: [{ id: "ag-1", unread_count: unread, read_through_sequence: String(after) }] })]);
    expect(paramsOf("thread.page").map(p => p.after_sequence)).toEqual(starts);
    const { value } = await read("run-1", "thread", "ag-1");
    expect(value.items[0].data.sequence).toBe(first);
    expect(value.olderItemsRemain).toBe(true);
  });

  it("extends a warm window over multiple pages without dropping context", async () => {
    const items = Array.from({ length: 151 }, (_, index) => ({ id: `m-${index + 7}`, data: { sequence: index + 7 } }));
    await cache.writeCached(
      { deviceId: "dev-1", entityId: "run-1", kind: "thread", sub: "ag-1" },
      { items: items.slice(0, 1), deliveredSequence: 7, olderItemsRemain: false },
    );
    script["thread.page"] = ({ after_sequence, limit }) => ({
      items: items.filter((item) => item.data.sequence > after_sequence).slice(0, limit),
      has_more: after_sequence + limit < 157,
      thread_total: 157,
      thread_last_sequence: 157,
    });

    await boot([branchItem({ agents: [{ id: "ag-1" }] })]);

    expect(paramsOf("thread.page")).toEqual([7, 107].map((after_sequence) => ({
      entity_id: "run-1", agent_id: "ag-1", after_sequence, limit: sync.LATEST_THREAD_ITEMS,
    })));
    const record = await read("run-1", "thread", "ag-1");
    expect(record.value).toMatchObject({ items, deliveredSequence: 157, knownTotalItems: 157, olderItemsRemain: false });
  });

  it("keeps the legacy forward-page append path when newest is omitted", () => {
    const held = {
      items: [{ id: "m-7", data: { sequence: 7 } }],
      deliveredSequence: 7,
      olderItemsRemain: false,
    };
    const merged = sync.threadWindow(held, {
      items: [{ id: "m-8", data: { sequence: 8 } }],
      has_more: true,
    });
    expect(merged.items.map((one) => one.id)).toEqual(["m-7", "m-8"]);
    expect(merged.deliveredSequence).toBe(8);
    expect(merged.olderItemsRemain).toBe(false);
  });

  it("does not lose a provisional send or a newer push when a gapped page lands", () => {
    const held = {
      items: [
        { id: "m-7", data: { sequence: 7 } },
        { id: "m-158", data: { sequence: 158 } },
        { id: "pending", data: { provisional: true, operation_id: "op-1", body: "still sending" } },
      ],
      deliveredSequence: 158,
      knownTotalItems: 158,
    };
    const merged = sync.threadWindow(held, {
      items: [{ id: "m-58", data: { sequence: 58 } }, { id: "m-157", data: { sequence: 157 } }],
      has_more: true,
      thread_last_sequence: 157,
      thread_total: 157,
    }, { newest: true });
    expect(merged.items.map((one) => one.id)).toEqual(["m-58", "m-157", "m-158", "pending"]);
    expect(merged.deliveredSequence).toBe(158);
    expect(merged.knownTotalItems).toBe(158);
    expect(merged.olderItemsRemain).toBe(true);
  });

  it("asks for the latest hundred when it holds no sequence, and remembers what is behind them", async () => {
    script["thread.page"] = () => ({ items: [{ id: "m-1", data: { sequence: 40 } }], has_more: true, thread_total: 900 });
    await boot([branchItem({ agents: [{ id: "ag-1" }] })]);
    expect(paramsOf("thread.page")).toEqual([
      { entity_id: "run-1", agent_id: "ag-1", limit: sync.LATEST_THREAD_ITEMS },
    ]);
    expect(sync.LATEST_THREAD_ITEMS).toBe(100);
    const record = await read("run-1", "thread", "ag-1");
    expect(record.value.olderItemsRemain).toBe(true);
    expect(record.value.deliveredSequence).toBe(40);
  });

  // A record made by a send is not a window: the reader wrote one message into
  // a conversation this cache had never read, so it says nothing about how far
  // back the conversation goes. The page that arrives IS that window — take
  // its `has_more`, or "load earlier" is off for the life of the record and
  // the reader can never scroll past the hundred items the page carried.
  it("lets the first page say how far back a record a send created reaches", async () => {
    const conversations = await import("../src/core/conversationCache.js");
    await conversations.writeProvisionalMessage(
      { deviceId: "dev-1", entityId: "run-1", kind: "thread", sub: "ag-1" },
      "op-1",
      { body: "ship it" },
    );
    script["thread.page"] = () => ({ items: [{ id: "m-1", data: { sequence: 500 } }], has_more: true, thread_total: 600 });

    await boot([branchItem({ agents: [{ id: "ag-1" }] })]);

    expect(paramsOf("thread.page")).toEqual([
      { entity_id: "run-1", agent_id: "ag-1", limit: sync.LATEST_THREAD_ITEMS },
    ]);
    const record = await read("run-1", "thread", "ag-1");
    expect(record.value.olderItemsRemain).toBe(true);
    expect(record.value.knownTotalItems).toBe(600);
    expect(record.value.deliveredSequence).toBe(500);
    // And the reader's own message is still standing in it.
    expect(record.value.items.map((one) => one.data.operation_id)).toEqual([undefined, "op-1"]);
  });

  it("stores a conversation under its conversation id where it has one", async () => {
    script["thread.page"] = () => ({ items: [{ id: "m-1", data: { sequence: 1 } }], has_more: false });
    await boot([branchItem({ agents: [{ id: "ag-1", conversation_id: "conv-9" }] })]);
    expect(await read("run-1", "thread", "conv-9")).toBeTruthy();
    expect(await read("run-1", "thread", "ag-1")).toBeUndefined();
  });

  // A project's conversation is not work that finishes: there is no branch
  // behind it to merge and no row to clear, and the project page offers it
  // whenever the reader opens the project. So it is read by every pass
  // however long it has been quiet — the inbox's Recent partition is about
  // work items, and a pass that applied it here would leave a reader who
  // opens their project page a blank panel until somebody says something.
  it("reads a project's conversation on a first sync, however long it has been quiet", async () => {
    script["project.list"] = () => ({ projects: [projectList] });
    await boot([branchItem({ agents: [{ id: "ag-1" }] }), projectRow()]);
    await firstPassSettled();
    expect(paramsOf("thread.page")).toContainEqual({
      entity_id: "run-proj",
      agent_id: "project-01M2",
      limit: 100,
    });
  });

  // The project page is a conversation page like a workspace's, so it gets
  // what one gets: the pass leads with it, and the realtime subscription
  // follows the reader onto it. Without this the page names no entity at all —
  // the one page in the app that heard nothing while its agent worked.
  it("follows the project's conversation while the reader is standing on the project page", async () => {
    script["project.list"] = () => ({ projects: [projectList] });
    await boot([branchItem({ agents: [{ id: "ag-1" }] }), projectRow()], {
      name: "project",
      deviceId: "dev-1",
      projectId: "p1",
    });

    const active = registeredWatchers.find((watcher) => watcher.id === "s-active");
    expect(active).toBeDefined();
    expect(active.entity).toBe("run-proj");
    expect(active.mode).toBe("realtime");
    // #495: verify the open conversation's priority separately from lists and task reads.
    const ahead = bridge.call.mock.calls
      .filter(([, params, envelope]) => envelope?.priority !== "background" && (params?.run_id || params?.entity_id))
      .map(([, params]) => params?.run_id || params?.entity_id);
    expect([...new Set(ahead)]).toEqual(["run-proj"]);
  });

  it("reads a quiet project conversation again on the pass a reconnect brings", async () => {
    script["project.list"] = () => ({ projects: [projectList] });
    script["thread.page"] = () => ({ items: [{ id: "m-1", data: { sequence: 4 } }], has_more: false });
    await boot([projectRow()]);
    contexts.get("dev-1").session = { device: "dev-1", again: true };
    stateListeners.forEach((fn) => fn());
    await settle();
    // The second read is the forward delta off what the first one stored, so
    // a resync costs a cursor rather than the conversation again.
    expect(paramsOf("thread.page").filter((params) => params.entity_id === "run-proj")).toEqual([
      { entity_id: "run-proj", agent_id: "project-01M2", limit: 100 },
      { entity_id: "run-proj", agent_id: "project-01M2", after_sequence: 4, limit: 100 },
    ]);
  });

  it("never asks for a whole conversation or a whole log on a warm cache", async () => {
    await cache.writeCached({ deviceId: "dev-1", entityId: "run-1", kind: "log" }, { commits: [{ hash: "c0" }], newest: "c0" });
    await cache.writeCached(
      { deviceId: "dev-1", entityId: "run-1", kind: "thread", sub: "ag-1" },
      { items: [{ id: "m-1", data: { sequence: 7 } }], deliveredSequence: 7 },
    );
    await boot([branchItem({ agents: [{ id: "ag-1" }] })]);
    expect(paramsOf("git.log").every((params) => params.since)).toBe(true);
    expect(paramsOf("thread.page").every((params) => params.after_sequence)).toBe(true);
  });
});

describe("the two bodies that never ride a push", () => {
  // `git.unpushed` answers one aggregate diff and no commit list. Which
  // commits are unpushed is the log's to say: the bridge marks every commit
  // ahead of the base on the row it writes for it.
  const ahead = (hashes) => ({
    commits: hashes.map((hash) => ({ hash, ahead_of_base: true })),
    newest: hashes[0] || null,
    reset: false,
  });

  it("reads the patch behind each unpushed commit it does not hold, under the cap", async () => {
    script["git.log"] = () => ahead(["h1", "h2"]);
    await cache.writeCached({ deviceId: "dev-1", entityId: "run-1", kind: "patch", sub: "h1" }, { hash: "h1" });
    await boot([branchItem()]);
    expect(paramsOf("git.show")).toEqual([
      { run_id: "run-1", hash: "h2", max_bytes: sync.COMMIT_PATCH_MAX_BYTES },
    ]);
    expect(sync.COMMIT_PATCH_MAX_BYTES).toBe(262144);
    expect((await read("run-1", "patch", "h2")).value.patch).toBe("diff --git");
  });

  it("keeps the file headers a commit over the cap is answered with", async () => {
    script["git.log"] = () => ahead(["h1"]);
    await cache.writeCached(
      { deviceId: "dev-1", entityId: "run-1", kind: "patch", sub: "h1" },
      { hash: "h1", patch: "diff --git a/one b/one\n", truncated: true, patch_bytes: 400000 },
    );
    await boot([branchItem()]);
    // Which files moved is what the cap answers with, and holding it is what
    // keeps the next pass off the wire. How they moved is the reader's ask,
    // made uncapped from the pane when they open the commit.
    expect(paramsOf("git.show")).toEqual([]);
  });

  it("reads the patches of at most twenty commits", async () => {
    script["git.log"] = () => ahead(Array.from({ length: 30 }, (_unused, index) => `h${index}`));
    await boot([branchItem()]);
    expect(calls("git.show")).toHaveLength(sync.UNPUSHED_COMMITS_MAX);
  });

  it("refuses a patch over the cap, whatever the bridge answered", async () => {
    script["git.log"] = () => ahead(["h1"]);
    script["git.show"] = () => ({ hash: "h1", patch: "x".repeat(sync.COMMIT_PATCH_MAX_BYTES + 1) });
    await boot([branchItem()]);
    expect(await read("run-1", "patch", "h1")).toBeUndefined();
  });

  it.each(["truncated", "ignored cap", "UTF-8 bytes"])("does not warm a %s patch again, including after sync restarts", async (sizeOutcome) => {
    script["git.log"] = () => ahead(["h1"]);
    script["git.show"] = (params) => sizeOutcome === "truncated"
      ? { hash: params.hash, patch: "file headers", truncated: true, patch_bytes: 400000 }
      : { hash: params.hash, patch: sizeOutcome === "UTF-8 bytes"
        ? "é".repeat(sync.COMMIT_PATCH_MAX_BYTES / 2 + 1) : "x".repeat(sync.COMMIT_PATCH_MAX_BYTES + 1) };
    await boot([branchItem()]);
    await sync.syncDevice("dev-1");
    sync.stopCacheSync();
    sync.startCacheSync();
    await passesSettled(sync, "dev-1");
    expect(calls("git.show")).toHaveLength(1);
    expect(await read("run-1", "patch", "h1")).toBeUndefined();
  });

  it.each(["timeout", "internal", "not_found"])("retries a %s patch failure on the next pass", async (error_code) => {
    script["git.log"] = () => ahead(["h1"]);
    script["git.show"] = () => { throw Object.assign(new Error("read failed"), { error_code }); };
    await boot([branchItem()]);
    script["git.show"] = ANSWERS["git.show"];
    await sync.syncDevice("dev-1");
    expect(calls("git.show")).toHaveLength(2);
    expect((await read("run-1", "patch", "h1")).value.patch).toBe("diff --git");
  });

  it("remembers warming size outcomes separately for each entity and device", async () => {
    script["git.log"] = () => ahead(["h1"]);
    script["git.show"] = (params) => ({ hash: params.hash, patch: "headers", truncated: true });
    const otherDevice = vi.fn(async (method, params) => answer(method, params));
    registerDevice("dev-2", otherDevice);
    await boot([branchItem(), branchItem({ run_id: "run-2", worktree_id: "wt-2", branch: "build/other" })]);
    await Promise.all([sync.syncDevice("dev-1"), sync.syncDevice("dev-2")]);
    expect(paramsOf("git.show").map((params) => params.run_id).sort()).toEqual(["run-1", "run-2"]);
    expect(otherDevice.mock.calls.filter(([method]) => method === "git.show")).toHaveLength(2);
  });

  it("drops a warming size outcome once its hash leaves the unpushed window", async () => {
    script["git.log"] = () => ahead(["h1"]);
    script["git.show"] = (params) => ({ hash: params.hash, patch: "headers", truncated: true });
    await boot([branchItem()]);
    await sync.syncDevice("dev-1");
    expect(calls("git.show")).toHaveLength(1);
    script["git.log"] = () => ({ ...ahead([]), reset: true });
    await sync.syncDevice("dev-1");
    script["git.log"] = () => ahead(["h1"]);
    await sync.syncDevice("dev-1");
    expect(calls("git.show")).toHaveLength(2);
  });

  it("skips oversized patch warming from git pushes as well as passes", async () => {
    script["git.log"] = () => ahead(["h1"]);
    script["git.show"] = (params) => ({ hash: params.hash, patch: "headers", truncated: true });
    await boot([branchItem()]);
    const background = registeredWatchers.find((watcher) => watcher.id === "s-background" && !watcher.disposed);
    background.onChanges([{ entity_id: "run-1", git: { log: ahead(["h1"]) } }]);
    await settle();
    await sync.syncDevice("dev-1");
    expect(calls("git.show")).toHaveLength(1);
  });

  it("forgets warming size outcomes when the entity is evicted", async () => {
    script["git.log"] = () => ahead(["h1"]);
    script["git.show"] = (params) => ({ hash: params.hash, patch: "headers", truncated: true });
    await boot([branchItem()]);
    await cache.evictEntity("dev-1", "run-1");
    await sync.syncDevice("dev-1");
    expect(calls("git.show")).toHaveLength(2);
  });

  it("keeps patches exactly at the warming byte cap", async () => {
    script["git.log"] = () => ahead(["h1"]);
    const patch = "é".repeat(sync.COMMIT_PATCH_MAX_BYTES / 2);
    script["git.show"] = (params) => ({ hash: params.hash, patch });
    await boot([branchItem()]);
    await sync.syncDevice("dev-1");
    expect(calls("git.show")).toHaveLength(1);
    expect((await read("run-1", "patch", "h1")).value.patch).toBe(patch);
  });

  it("lets a reviewer fetch and page a commit whose warming was skipped", async () => {
    const hash = "a".repeat(40);
    const { pagedAnswer, patchFor } = await import("./gitWireFixture.js");
    const whole = patchFor("src/big.js", Array.from({ length: 12000 }, (_unused, index) => `committed line ${index} of the file`));
    const commit = { hash, subject: "large commit", short: "aaaaaaa", ahead_of_base: true };
    script["git.log"] = () => ({ commits: [commit], newest: hash });
    script["git.show"] = () => ({ hash, patch: "headers", truncated: true, patch_bytes: whole.length });
    await boot([branchItem()]);
    await sync.syncDevice("dev-1");
    expect(calls("git.show")).toHaveLength(1);

    const events = await import("../src/core/changeEvents.js");
    const capabilities = vi.spyOn(events, "bridgeCapabilities").mockReturnValue({ bodies: { pages: true }, diffs: { perFile: true } });
    const { scopeFor } = await import("../src/core/cacheScope.js");
    const { mountGitPane } = await import("../src/core/gitPane.js");
    const pages = await import("../src/core/bodyPages.js");
    const callRpc = vi.fn(async (method, params) => method === "git.show"
      ? { ...commit, patch: whole, truncated: false, ...(params.range ? pagedAnswer(whole, params.range.offset, { version: "large-v1" }) : {}) }
      : answer(method, params));
    const container = document.createElement("div");
    document.body.appendChild(container);
    const pane = mountGitPane(container, { scope: { run_id: "run-1" }, callRpc, cacheScope: scopeFor("dev-1") });
    try {
      await vi.waitFor(() => expect(container.querySelector(".crow")).toBeTruthy());
      container.querySelector(".crow").dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await vi.waitFor(async () => expect((await read("run-1", "patch", hash))?.value).toMatchObject({ paged: true, of: "large-v1" }));
      expect(callRpc.mock.calls.filter(([method]) => method === "git.show").map(([, params]) => params)).toEqual([
        { run_id: "run-1", hash },
        { run_id: "run-1", hash, range: { offset: 0, bytes: pages.BODY_PAGE_BYTES } },
      ]);
      expect((await pages.readBodyPages({ deviceId: "dev-1", entityId: "run-1", kind: "patch", sub: hash }, "large-v1")).pages).toHaveLength(1);
    } finally {
      pane.dispose();
      container.remove();
      capabilities.mockRestore();
    }
  });

  it("does not record a warming size outcome from a stopped pass", async () => {
    script["git.log"] = () => ahead(["h1"]);
    let release;
    script["git.show"] = () => new Promise((resolve) => { release = resolve; });
    board = [branchItem()];
    sync.startCacheSync();
    await called(bridge.call, () => calls("git.show").length === 1);
    sync.stopCacheSync();
    release({ hash: "h1", patch: "headers", truncated: true });
    await settle();
    script["git.show"] = ANSWERS["git.show"];
    sync.startCacheSync();
    await passesSettled(sync, "dev-1");
    expect(calls("git.show")).toHaveLength(2);
    expect((await read("run-1", "patch", "h1")).value.patch).toBe("diff --git");
  });

  it("retains filtered patches while their commit is unpushed and drops them with that commit", async () => {
    const sub = JSON.stringify(["h1", "src/a:one.js"]);
    const head = { deviceId: "dev-1", entityId: "run-1", kind: "patch", sub };
    const pages = await import("../src/core/bodyPages.js");
    await pages.writeBodyPages(head, pages.textPagesOf("diff --git a/x b/x\n+one\n", { of: "h1", bytes: 8 }));
    await cache.writeCached(head, { hash: "h1", paged: true });
    script["git.log"] = () => ahead(["h1"]);
    await boot([branchItem()]);
    expect((await read("run-1", "patch", sub))?.value.hash).toBe("h1");
    script["git.log"] = () => ({ ...ahead([]), reset: true });
    await sync.syncDevice("dev-1");
    expect(await read("run-1", "patch", sub)).toBeUndefined();
    expect((await pages.readBodyPages(head, "h1")).pages).toEqual([]);
  });

  it("lets go of the patch of a commit that is no longer unpushed", async () => {
    await cache.writeCached({ deviceId: "dev-1", entityId: "run-1", kind: "patch", sub: "gone" }, { hash: "gone" });
    await boot([branchItem()]);
    expect(await read("run-1", "patch", "gone")).toBeUndefined();
  });

  // A patch too big for one record is a head beside its pages (#95): letting
  // go of the commit lets go of both.
  it("lets go of the pages of a paged patch whose commit is no longer unpushed", async () => {
    const head = { deviceId: "dev-1", entityId: "run-1", kind: "patch", sub: "gone" };
    const pages = await import("../src/core/bodyPages.js");
    await pages.writeBodyPages(head, pages.textPagesOf("diff --git a/x b/x\n+one\n", { of: "gone", bytes: 8 }));
    await cache.writeCached(head, { hash: "gone", paged: true });
    await boot([branchItem()]);
    expect(await read("run-1", "patch", "gone")).toBeUndefined();
    expect((await pages.readBodyPages(head, "gone")).pages).toEqual([]);
  });

  // The hunks are the largest thing a workspace holds and nobody is looking
  // at them during a pass: the record gets the stat, the files and the key,
  // and the Changes surface reads the body when it opens over it.
  it("reads the working-tree diff without its hunks, and only where the cache holds none", async () => {
    script["run.diff"] = (params) => (params.patch === false
      ? { diff_key: "d1", stat: { files_changed: 1 }, files: [{ path: "src/a.js" }] }
      : { patch: "the whole diff", diff_key: "d1" });
    await boot([branchItem()]);
    expect(paramsOf("run.diff")).toEqual([{ run_id: "run-1", patch: false }]);
    const record = (await read("run-1", "diff")).value;
    expect(record.patch, "no body was asked for or written").toBeUndefined();
    expect(record.diff_key, "and the key that names one is held").toBe("d1");
    expect(record.files).toHaveLength(1);

    bridge.call.mockClear();
    sync.stopCacheSync();
    sync.startCacheSync();
    await settle();
    expect(calls("run.diff")).toEqual([]);
  });
});

describe("the lifetime rules a pass applies", () => {
  it("ages a Recent workspace's data out, and reads what survived", async () => {
    const old = Date.now() - 100 * 3600 * 1000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(old);
    await cache.writeCached({ deviceId: "dev-1", entityId: "run-2", kind: "status" }, { head: "stale" });
    clock.mockRestore();
    await cache.writeCached({ deviceId: "dev-1", entityId: "run-3", kind: "status" }, { head: "warm" });

    const quiet = { anchor: ago(40), last_activity: ago(30) };
    await boot([
      branchItem(),
      branchItem({ branch: "b2", run_id: "run-2", worktree_id: "wt-2", ...quiet }),
      branchItem({ branch: "b3", run_id: "run-3", worktree_id: "wt-3", ...quiet }),
    ]);
    // A quiet wire does not imply that the pass's sweep and reads finished.
    await passesSettled(sync, "dev-1");

    // run-2's data aged out, so it is cold and nothing was read for it.
    expect(await read("run-2", "status")).toBeUndefined();
    expect(paramsOf("git.status").map((params) => params.run_id)).toEqual(["run-1", "run-3"]);
  });

  // A push says a row finished, and the workspace's data goes with it. A tab
  // that was not open to hear that push boots to a board that already says so,
  // and the rule has to hold there too.
  it("lets go of the data of a row the board lists as over", async () => {
    await cache.writeCached({ deviceId: "dev-1", entityId: "run-2", kind: "status" }, { head: "old" });
    await cache.writeCached({ deviceId: "dev-1", entityId: "run-2", kind: "thread", sub: "ag-1" }, { items: [] });
    await boot([
      branchItem(),
      branchItem({ branch: "b2", run_id: "run-2", worktree_id: "wt-2", state: "merged" }),
    ]);
    await passesSettled(sync, "dev-1");
    expect(await read("run-2", "status")).toBeUndefined();
    expect(await read("run-2", "thread", "ag-1")).toBeUndefined();
    // The row stays: the board is what lists it, and it still does.
    expect(await read("run-2", "row")).toBeTruthy();
  });

  it("takes everything from an entity the board has stopped naming", async () => {
    await cache.writeCached({ deviceId: "dev-1", entityId: "run-9", kind: "status" }, {});
    await cache.writeCached({ deviceId: "dev-1", entityId: "run-9", kind: "row" }, {});
    await boot([branchItem()]);
    expect(await read("run-9", "status")).toBeUndefined();
    expect(await read("run-9", "row")).toBeUndefined();
    expect(await read("run-1", "row")).toBeTruthy();
  });

  // Tasks left the board, so no board will ever name one and no pass will
  // ever fill one: the task surface's records are written by the surface
  // alone (core/taskCache.js) and are the frame it mounts from. A pass that
  // took them would leave that frame for ever unpainted.
  it("leaves a task's own records where the board does not name the task", async () => {
    const taskRecord = (sub, value) =>
      cache.writeCached({ deviceId: "dev-1", entityId: "task-7", kind: "task", sub }, value);
    await taskRecord("get", { task_id: "task-7" });
    await taskRecord("stages", { stages: [] });
    await taskRecord("stage:1", { doc: "# one" });
    await cache.writeCached({ deviceId: "dev-1", entityId: "task-7", kind: "status" }, {});

    await boot([branchItem()]);

    expect((await read("task-7", "task", "get")).value).toEqual({ task_id: "task-7" });
    expect(await read("task-7", "task", "stages")).toBeTruthy();
    expect(await read("task-7", "task", "stage:1")).toBeTruthy();
    // Everything else that entity held is still the board's to take away.
    expect(await read("task-7", "status")).toBeUndefined();
  });
});

describe("draft ownership reconciliation", () => {
  const workspace = { id: "ws-1", workspace_id: "ws-1", project_id: "p1", entity_id: "run-1", conversations: [{ conversation_id: "conv-1" }] };
  const settings = { deviceId: "dev-1", entityId: "ws-1", kind: "ui-draft", sub: "workspace-settings:" };
  const chat = { deviceId: "dev-1", entityId: "conv-1", kind: "ui-draft", sub: "chat:agent:run-1:ag-1" };
  const commit = { deviceId: "dev-1", entityId: "run-1", kind: "ui-draft", sub: "run-1" };
  const worktree = { deviceId: "dev-1", entityId: "run-1", kind: "ui-draft", sub: "worktree:run-1" };
  const changes = { deviceId: "dev-1", entityId: "run-1", kind: "ui-draft", sub: "changes:inline-comments" };
  const pushBoard = async (state) => {
    registeredWatchers.find((watcher) => watcher.id === "s-inbox" && !watcher.disposed)
      .onChanges([{ entity_id: "board", state }]);
    await settle();
  };

  it("writes ownership lists while the UI draft read is still pending", async () => {
    const ui = await import("../src/core/localUiStore.js");
    let release;
    vi.spyOn(ui, "uiDraftRecords").mockImplementation(() => new Promise((resolve) => {
      release = () => resolve([]);
    }));
    sync.startCacheSync();
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await vi.waitFor(async () => expect((await read("", "projects"))?.value).toHaveLength(1));
    expect((await read("", "workspaces"))?.value).toEqual([]);
    release();
  });

  it("writes ownership lists when draft preparation rejects", async () => {
    const ui = await import("../src/core/localUiStore.js");
    vi.spyOn(ui, "uiDraftRecords").mockRejectedValue(new Error("UI store unavailable"));
    await boot([]);
    expect((await read("", "projects"))?.value).toHaveLength(1);
    expect((await read("", "workspaces"))?.value).toEqual([]);
  });

  it("does not confirm a pushed list whose owner IDs are unchanged", async () => {
    const ui = await import("../src/core/localUiStore.js");
    script["workspace.list"] = () => ({ workspaces: [workspace] });
    script["project.list"] = () => ({ projects: [{ project_id: "p1", conversations: [] }] });
    await boot([]);
    await ui.writeUiRecord(settings, { name: "unfinished" });
    const before = ["board.list", "project.list", "workspace.list"].map((method) => calls(method).length);
    await pushBoard({ workspaces: [{ ...workspace, name: "renamed" }], projects: [{ project_id: "p1", name: "renamed" }] });
    expect(["board.list", "project.list", "workspace.list"].map((method) => calls(method).length)).toEqual(before);
    expect((await ui.readUiRecord(settings))?.value).toEqual({ name: "unfinished" });
  });

  it("does not confirm an unchanged pushed project list", async () => {
    const ui = await import("../src/core/localUiStore.js");
    const project = { project_id: "p1", entity_id: "run-proj", conversations: [{ conversation_id: "conv-proj" }] };
    const projectChat = { deviceId: "dev-1", entityId: "conv-proj", kind: "ui-draft", sub: "chat:agent:run-proj:ag-1" };
    script["project.list"] = () => ({ projects: [project] });
    await boot([]);
    await ui.writeUiRecord(projectChat, { body: "unsent" });
    const before = ["board.list", "project.list", "workspace.list"].map((method) => calls(method).length);
    await pushBoard({ projects: [{ ...project, name: "renamed" }] });
    expect(["board.list", "project.list", "workspace.list"].map((method) => calls(method).length)).toEqual(before);
    expect((await ui.readUiRecord(projectChat))?.value).toEqual({ body: "unsent" });
  });

  it("uses the displaced owner list when a pushed removal outruns the UI draft read", async () => {
    const ui = await import("../src/core/localUiStore.js");
    script["workspace.list"] = () => ({ workspaces: [workspace] });
    script["project.list"] = () => ({ projects: [{ project_id: "p1", conversations: [] }] });
    await boot([]);
    for (const address of [settings, chat, commit, worktree, changes]) await ui.writeUiRecord(address, { body: "unsent" });
    const original = ui.uiDraftRecords;
    let release;
    let scanStarted = false;
    vi.spyOn(ui, "uiDraftRecords").mockImplementation(async (...args) => {
      scanStarted = true;
      const entries = await original(...args);
      await new Promise((resolve) => { release = resolve; });
      return entries;
    });
    const originalRead = cache.readCached;
    let releaseOldList;
    const oldListRead = vi.spyOn(cache, "readCached").mockImplementation((address) => {
      if (address.kind === "workspaces" && scanStarted && !releaseOldList) {
        return new Promise((resolve) => {
          releaseOldList = async () => resolve(await originalRead(address));
        });
      }
      return originalRead(address);
    });
    script["workspace.list"] = () => ({ workspaces: [] });
    await pushBoard({ workspaces: [] });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    expect((await originalRead({ deviceId: "dev-1", entityId: "", kind: "workspaces" }))?.value).toEqual([]);
    release();
    await releaseOldList?.();
    oldListRead.mockRestore();
    await vi.waitFor(async () => {
      for (const address of [settings, chat, commit, worktree, changes]) expect(await ui.readUiRecord(address)).toBeUndefined();
    });
  });

  it("prunes deleted owners during sync even when no replica entity records remain", async () => {
    const ui = await import("../src/core/localUiStore.js");
    await cache.writeCached({ deviceId: "dev-1", entityId: "", kind: "workspaces" }, [workspace]);
    await ui.writeUiRecord(settings, { name: "unfinished" });
    await ui.writeUiRecord(chat, { body: "unsent" });
    script["project.list"] = () => ({ projects: [{ project_id: "p1", conversations: [] }] });
    await boot([]);
    await vi.waitFor(async () => {
      expect(await ui.readUiRecord(settings)).toBeUndefined();
      expect(await ui.readUiRecord(chat)).toBeUndefined();
    });
  });

  it("starts draft deletion only after the new ownership list has been written", async () => {
    const ui = await import("../src/core/localUiStore.js");
    await cache.writeCached({ deviceId: "dev-1", entityId: "", kind: "workspaces" }, [workspace]);
    await ui.writeUiRecord(settings, { name: "unfinished" });
    script["project.list"] = () => ({ projects: [{ project_id: "p1", conversations: [] }] });
    const originalDelete = ui.deleteUiDraftsIfUnwritten;
    const deletion = vi.spyOn(ui, "deleteUiDraftsIfUnwritten").mockImplementation(async (...args) => {
      expect((await read("", "workspaces"))?.value).toEqual([]);
      return originalDelete(...args);
    });
    await boot([]);
    await vi.waitFor(() => expect(deletion).toHaveBeenCalled());
    expect(await ui.readUiRecord(settings)).toBeUndefined();
  });

  it("prunes a deleted owner while another board row remains active", async () => {
    const ui = await import("../src/core/localUiStore.js");
    await cache.writeCached({ deviceId: "dev-1", entityId: "", kind: "workspaces" }, [workspace]);
    for (const address of [settings, chat, commit, worktree, changes]) await ui.writeUiRecord(address, { body: "unsent" });
    script["project.list"] = () => ({ projects: [{ project_id: "p1", conversations: [] }] });
    await boot([branchItem({ run_id: "run-2", worktree_id: "wt-2" })]);
    await vi.waitFor(async () => {
      for (const address of [settings, chat, commit, worktree, changes]) expect(await ui.readUiRecord(address)).toBeUndefined();
    });
  });

  it("prunes after evicting a deleted owner's replica records", async () => {
    const ui = await import("../src/core/localUiStore.js");
    await cache.writeCached({ deviceId: "dev-1", entityId: "", kind: "workspaces" }, [workspace]);
    await cache.writeCached({ deviceId: "dev-1", entityId: "run-1", kind: "row" }, branchItem());
    await cache.writeCached({ deviceId: "dev-1", entityId: "run-1", kind: "status" }, { head: "old" });
    await ui.writeUiRecord(chat, { body: "unsent" });
    script["project.list"] = () => ({ projects: [{ project_id: "p1", conversations: [] }] });
    let boardReads = 0;
    let releaseConfirmation;
    script["board.list"] = () => {
      boardReads += 1;
      if (boardReads === 2) return new Promise((resolve) => { releaseConfirmation = () => resolve({ items: [] }); });
      return { items: [] };
    };
    sync.startCacheSync();
    await vi.waitFor(() => expect(releaseConfirmation).toBeTypeOf("function"));
    await vi.waitFor(async () => expect(await read("run-1", "status")).toBeUndefined());
    releaseConfirmation();
    await vi.waitFor(async () => expect(await ui.readUiRecord(chat)).toBeUndefined());
  });

  it("keeps a draft when fresh confirmation names its owner after a late UI read", async () => {
    const ui = await import("../src/core/localUiStore.js");
    await cache.writeCached({ deviceId: "dev-1", entityId: "", kind: "workspaces" }, [workspace]);
    await ui.writeUiRecord(settings, { name: "unfinished" });
    const original = ui.uiDraftRecords;
    let release;
    vi.spyOn(ui, "uiDraftRecords").mockImplementation(async (...args) => {
      const entries = await original(...args);
      await new Promise((resolve) => { release = resolve; });
      return entries;
    });
    script["project.list"] = () => ({ projects: [{ project_id: "p1", conversations: [] }] });
    sync.startCacheSync();
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    expect((await read("", "workspaces"))?.value).toEqual([]);
    script["workspace.list"] = () => ({ workspaces: [workspace] });
    release();
    await vi.waitFor(() => expect(calls("workspace.list")).toHaveLength(2));
    expect((await ui.readUiRecord(settings))?.value).toEqual({ name: "unfinished" });
  });

  it("never treats the failed workspace-list fallback as proof of draft deletion", async () => {
    const ui = await import("../src/core/localUiStore.js");
    await cache.writeCached({ deviceId: "dev-1", entityId: "", kind: "workspaces" }, [workspace]);
    await ui.writeUiRecord(settings, { name: "unfinished" });
    await ui.writeUiRecord(chat, { body: "unsent" });
    script["workspace.list"] = () => { throw new Error("away"); };
    await boot([]);
    expect((await ui.readUiRecord(settings)).value).toEqual({ name: "unfinished" });
    expect((await ui.readUiRecord(chat)).value).toEqual({ body: "unsent" });
  });

  it("retains drafts when a newer push overtakes an empty workspace list", async () => {
    const ui = await import("../src/core/localUiStore.js");
    const { notePush } = await import("../src/core/pushFence.js");
    await ui.writeUiRecord(settings, { name: "unfinished" });
    script["workspace.list"] = () => {
      notePush({ deviceId: "dev-1", entityId: "", kind: "workspaces" });
      return { workspaces: [] };
    };
    await boot([]);
    expect((await ui.readUiRecord(settings)).value).toEqual({ name: "unfinished" });
  });
});

describe("no timers", () => {
  it("tasks nothing in an hour of wall clock", async () => {
    await boot([branchItem()]);
    bridge.call.mockClear();
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(60 * 60 * 1000);
    } finally {
      vi.useRealTimers();
    }
    await settle();
    expect(bridge.call).not.toHaveBeenCalled();
  });

  it("registers no watcher that polls", async () => {
    await boot([branchItem()]);
    expect(registeredWatchers.map((watcher) => watcher.intervalMs)).toEqual([undefined, undefined]);
  });
});

describe("when a pass runs", () => {
  it("runs once for a session, however often the device's state is announced", async () => {
    await boot([branchItem()]);
    const first = calls("board.list").length;
    stateListeners.forEach((fn) => fn());
    stateListeners.forEach((fn) => fn());
    await settle();
    expect(calls("board.list")).toHaveLength(first);
  });

  it("runs again for the session a reconnect brought", async () => {
    await boot([branchItem()]);
    contexts.get("dev-1").session = { device: "dev-1", again: true };
    stateListeners.forEach((fn) => fn());
    await settle();
    expect(calls("board.list")).toHaveLength(2);
  });

  it("takes the session up again when the lists did not answer", async () => {
    script["board.list"] = () => {
      throw new Error("the bridge was busy");
    };
    await boot([branchItem()]);
    // Subscribed before the lists were asked for (#142), so what changes from
    // here on is heard while the session waits to be read again.
    expect(registeredWatchers.map((watcher) => watcher.id)).toEqual(["s-inbox", "s-background"]);

    script = {};
    stateListeners.forEach((fn) => fn());
    await settle();
    expect(calls("board.list")).toHaveLength(2);
    expect(registeredWatchers.map((watcher) => watcher.id)).toEqual(["s-inbox", "s-background"]);
  });

  it("runs again when the tab comes back", async () => {
    await boot([branchItem()]);
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(calls("board.list")).toHaveLength(2);
  });

  it("catches up on focus when a covered window never became hidden", async () => {
    await boot([branchItem()]);
    const clock = vi.spyOn(Date, "now");
    try {
      window.dispatchEvent(new Event("blur"));
      clock.mockReturnValue(Date.now() + 10_000);
      window.dispatchEvent(new Event("focus"));
      await settle();
      expect(calls("board.list")).toHaveLength(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("leaves the whole job to the tab that holds the lock", async () => {
    vi.stubGlobal("navigator", { locks: { request: vi.fn(async () => undefined) } }); // never granted
    vi.resetModules();
    cache = await import("../src/core/localCache.js");
    sync = await import("../src/core/cacheSync.js");
    await boot([branchItem()]);
    expect(bridge.call).not.toHaveBeenCalled();
    expect(await read("", "feed")).toBeUndefined();
    vi.unstubAllGlobals();
  });

  // A phone freezes a backgrounded tab where it stands. A frozen tab that
  // holds this lock is doing none of the work and will never hand it back, so
  // queueing behind it for ever is a tab that reads nothing all session.
  it("does the job itself when the tab holding the lock never hands it back", async () => {
    vi.stubGlobal("navigator", { locks: { request: vi.fn(async () => undefined) } }); // never granted
    vi.resetModules();
    cache = await import("../src/core/localCache.js");
    sync = await import("../src/core/cacheSync.js");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      board = [branchItem()];
      sync.startCacheSync();
      await settle();
      expect(bridge.call).not.toHaveBeenCalled(); // still queueing

      await vi.advanceTimersByTimeAsync(sync.LOCK_WAIT_MS);
      await settle();
      expect(calls("board.list")).toHaveLength(1);
      expect(registeredWatchers.map((watcher) => watcher.id)).toEqual(["s-inbox", "s-background"]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe("a refresh requested during a pass", () => {
  /** Hold exactly one read, and signal when it is on the wire. The pass's own
   *  promise drains its IndexedDB work after this read is released. */
  const holdNextRead = (method, reply = ANSWERS[method]) => {
    let release;
    let started;
    const reading = new Promise((resolve) => { started = resolve; });
    script[method] = (params) => {
      delete script[method];
      const result = reply(params);
      const held = new Promise((resolve) => { release = () => resolve(result); });
      started();
      return held;
    };
    return { reading, release: () => release() };
  };

  it("coalesces a same-session connection request with the active pass", async () => {
    await boot([branchItem()]);
    const held = holdNextRead("git.status");
    const first = sync.syncDevice("dev-1");
    await held.reading;
    const joined = sync.syncDevice("dev-1", "connection");
    held.release();
    expect(await Promise.all([first, joined])).toEqual([true, true]);
    expect(calls("board.list")).toHaveLength(2);
  });

  it("repairs read state without lists, selection, ownership cleanup or a sync pass", async () => {
    await boot([branchItem()]);
    const before = bridge.call.mock.calls.length;
    const stale = { deviceId: "dev-1", entityId: "unlisted-owner", kind: "terminals" };
    await cache.writeCached(stale, { tabs: [] });
    const held = holdNextRead("board.list");
    const repair = sync.syncDevice("dev-1", "read-state");
    await held.reading;
    expect(sync.passInFlight("dev-1")).toBeNull();
    held.release();
    expect(await repair).toBe(true);
    expect(bridge.call.mock.calls.slice(before).map(([method]) => method)).toEqual(["board.list"]);
    expect(await cache.readCached(stale)).toBeDefined();
  });

  it("lets the connection ring settle while a targeted repair is held", async () => {
    board = [branchItem()];
    const foreground = holdNextRead("git.status");
    const ring = [];
    const unsubscribe = sync.subscribeConnectionSync((value) => ring.push(value));
    sync.startCacheSync();
    await foreground.reading;
    const boardRead = holdNextRead("board.list");
    const repair = sync.syncDevice("dev-1", "read-state");
    await boardRead.reading;
    foreground.release();
    await passesSettled(sync, "dev-1");
    expect(ring.at(-1)).toBe(false);
    expect(sync.passInFlight("dev-1")).toBeNull();
    boardRead.release();
    expect(await repair).toBe(true);
    expect(ring).toEqual([false, true, false]);
    unsubscribe();
  });

  it("keeps a genuine mutation successor immediate and labelled mutation during a held read repair", async () => {
    const { syncDiagnostics } = await import("../src/core/syncDiagnostics.js");
    board = [branchItem()];
    const foreground = holdNextRead("git.status");
    sync.startCacheSync();
    await foreground.reading;
    const boardRead = holdNextRead("board.list");
    const repair = sync.syncDevice("dev-1", "read-state");
    await boardRead.reading;
    const mutation = sync.syncDevice("dev-1", "mutation");
    foreground.release();
    expect(await mutation).toBe(true);
    expect(calls("project.list")).toHaveLength(2);
    expect(calls("git.status")).toHaveLength(2);
    const period = syncDiagnostics.report().periods[0];
    expect(period.passes).toHaveLength(2);
    expect(period.passes[0].successorRequests).toEqual({ mutation: 1 });
    expect(period.stop).toEqual(expect.any(Number));
    boardRead.release();
    expect(await repair).toBe(true);
    expect(syncDiagnostics.report().periods[0].passes).toHaveLength(2);
  });

  it("uses a roster dispatched after the read-state ack, then repairs between passes", async () => {
    projectWorkersSupported = true;
    const project = { ...projectList, entity_id: "owner", run_id: "owner" };
    let unread = 1;
    const roster = () => ({ entity_id: "owner", pinned_agent_id: "pin", agents: [{ id: "pin", unread_count: unread }] });
    script["agent.list"] = roster;
    await cache.writeCached({ deviceId: "dev-1", entityId: "", kind: "projects" }, [project]);
    board = [branchItem({ run_id: "owner", agents: roster().agents })];
    const lists = holdNextRead("project.list", () => ({ projects: [project] }));
    sync.startCacheSync();
    await lists.reading;
    try {
      script["entity.seen"] = () => { unread = 0; return {}; };
      await bridge.call("entity.seen", { entity_id: "owner" });
      expect(await sync.syncDevice("dev-1", "read-state")).toBe(true);
      expect(calls("agent.list")).toHaveLength(0);
    } finally { lists.release(); }
    await passesSettled(sync, "dev-1");
    expect(calls("agent.list")).toHaveLength(1);
    expect((await read("owner", "project-agents")).value.agents[0].unread_count).toBe(0);
    expect(await sync.syncDevice("dev-1", "read-state")).toBe(true);
    expect(calls("agent.list")).toHaveLength(2);
    expect((await read("owner", "project-agents")).value.agents[0].unread_count).toBe(0);
  });

  it("retains a targeted repair when the read-state ack arrives during an in-flight roster read", async () => {
    projectWorkersSupported = true;
    const project = { ...projectList, entity_id: "owner", run_id: "owner" };
    let unread = 1;
    const roster = () => ({ entity_id: "owner", pinned_agent_id: "pin", agents: [{ id: "pin", unread_count: unread }] });
    script["agent.list"] = roster;
    script["project.list"] = () => ({ projects: [project] });
    await boot([branchItem({ run_id: "owner", agents: roster().agents })]);
    const dispatched = holdNextRead("agent.list", roster);
    const pass = sync.syncDevice("dev-1", "mutation");
    await dispatched.reading;
    script["agent.list"] = roster;
    script["entity.seen"] = () => { unread = 0; return {}; };
    await bridge.call("entity.seen", { entity_id: "owner" });
    const repair = sync.syncDevice("dev-1", "read-state");
    await vi.waitFor(() => expect(calls("board.list")).toHaveLength(3));
    dispatched.release();
    expect(await Promise.all([pass, repair])).toEqual([true, true]);
    expect(calls("agent.list")).toHaveLength(3);
    expect((await read("owner", "project-agents")).value.agents[0].unread_count).toBe(0);
  });

  it("repairs read state independently of the active pass", async () => {
    await boot([branchItem()]);
    const held = holdNextRead("git.status");
    const first = sync.syncDevice("dev-1");
    await held.reading;
    const joined = sync.syncDevice("dev-1", "read-state");
    held.release();
    expect(await Promise.all([first, joined])).toEqual([true, true]);
    expect(calls("board.list")).toHaveLength(3);
    expect(calls("project.list")).toHaveLength(2);
    expect(calls("workspace.list")).toHaveLength(2);
    expect(calls("git.status")).toHaveLength(2);
    expect(calls("tasks.list")).toHaveLength(2);
  });

  it.each(["mutation"])("keeps terminal-only pushes newer than %s cleanup's board read", async (reason) => {
    await boot([branchItem()]);
    const held = holdNextRead("board.list");
    const refresh = sync.syncDevice("dev-1", reason);
    await held.reading;
    const background = registeredWatchers.find((watcher) => watcher.id === "s-background" && !watcher.disposed);
    const tabs = [{ term_id: "new-tab" }];
    await background.onChanges([{ entity_id: "new-owner", terminals: { tabs } }]);
    expect((await read("new-owner", "terminals"))?.value?.tabs).toEqual(tabs);
    held.release();
    expect(await refresh).toBe(true);
    expect((await read("new-owner", "terminals"))?.value?.tabs).toEqual(tabs);

    // Protection belongs to this snapshot only. A later authoritative board
    // that still omits the owner can collect it without another push.
    await sync.syncDevice("dev-1", reason);
    expect(await read("new-owner", "terminals")).toBeUndefined();
  });

  it("rechecks a terminal push after unnamed-owner cleanup's cache read", async () => {
    await boot([branchItem()]);
    await cache.writeCached({ deviceId: "dev-1", entityId: "new-owner", kind: "terminals" }, { tabs: [] });
    const original = cache.cachedSubKeys;
    let release;
    let started;
    const reading = new Promise((resolve) => { started = resolve; });
    const subkeys = vi.spyOn(cache, "cachedSubKeys").mockImplementation((deviceId, entityId, kind) => {
      if (entityId !== "new-owner") return original(deviceId, entityId, kind);
      subkeys.mockRestore();
      started();
      return new Promise((resolve) => { release = () => resolve([]); });
    });
    const refresh = sync.syncDevice("dev-1", "mutation");
    await reading;
    const background = registeredWatchers.find((watcher) => watcher.id === "s-background" && !watcher.disposed);
    const tabs = [{ term_id: "during-cleanup" }];
    await background.onChanges([{ entity_id: "new-owner", terminals: { tabs } }]);
    release();
    expect(await refresh).toBe(true);
    expect((await read("new-owner", "terminals"))?.value?.tabs).toEqual(tabs);
  });

  it.each([false, true])("atomically retains a queued write during cleanup (task exemption: %s)", async (taskExempt) => {
    await boot([branchItem()]);
    const address = { deviceId: "dev-1", entityId: "new-owner", kind: "terminals" };
    await cache.writeCached(address, { tabs: [] });
    if (taskExempt) await cache.writeCached({ ...address, kind: "task", sub: "get" }, { id: "kept-task" });
    const events = [];
    const tabs = [{ term_id: "queued-before-eviction" }];
    const prefix = "dev-1|new-owner|";
    const db = await new Promise((resolve) => {
      const request = indexedDB.open("build-cache");
      request.onsuccess = () => resolve(request.result);
    });
    const proto = Object.getPrototypeOf(db.transaction("records").objectStore("records"));
    const originalKeys = proto.getAllKeys;
    const originalDelete = proto.delete;
    let writer;
    let queued = false;
    // Queue the real writer from the real final read request's success event.
    // The cleanup guard resumes before that writer commits.
    proto.getAllKeys = function (range, ...args) {
      const request = originalKeys.call(this, range, ...args);
      const target = taskExempt ? prefix : `${prefix}task|`;
      if (!queued && range?.lower === target) request.addEventListener("success", () => {
        if (queued) return;
        queued = true;
        events.push("writer queued");
        writer = cache.writeCached(address, { tabs }).then(() => events.push("writer committed"));
      });
      return request;
    };
    proto.delete = function (key) {
      const request = originalDelete.call(this, key);
      if (String(key?.lower || key).startsWith(prefix)) request.addEventListener("success", () => events.push("delete executed"));
      return request;
    };
    try {
      expect(await sync.syncDevice("dev-1", "mutation")).toBe(true);
      await writer;
      expect(queued).toBe(true);
      expect(events.slice(0, 2)).toEqual(["writer queued", "writer committed"]);
      expect((await read("new-owner", "terminals"))?.value?.tabs, events.join(" → ")).toEqual(tabs);
      expect(events).toEqual(["writer queued", "writer committed"]);
      if (taskExempt) expect((await read("new-owner", "task", "get"))?.value).toEqual({ id: "kept-task" });
    } finally {
      proto.getAllKeys = originalKeys;
      proto.delete = originalDelete;
      db.close();
    }
  });

  const cleanupPushCases = {
    state: ["state-only"], thread: ["thread-append", "thread-trim"],
    git: ["git-log-only"], tasks: ["tasks-invalidation"],
    files: ["files-root", "files-paths", "files-truncated"], terminals: ["terminals-only"],
  };

  it("enumerates cleanup regression fixtures for every dispatched push kind", () => {
    expect(Object.keys(cleanupPushCases).sort()).toEqual([...sync.syncPushKinds].sort());
  });

  const cleanupMessage = (sequence) => ({ type: "message", data: { id: `m-${sequence}`, sequence, body: `message ${sequence}` } });
  const cleanupPayload = (variant) => ({
    "state-only": { state: branchItem({ run_id: "new-owner", branch: "new-branch" }) },
    "thread-append": { thread: [{ agent_id: "ag-new", thread_id: "t-new", thread_generation_revision: 1,
      since_sequence: 2, last_sequence: 3, thread_total: 3, items: [cleanupMessage(3)] }] },
    "thread-trim": { thread: [{ agent_id: "ag-new", thread_id: "t-new", thread_generation_revision: 1,
      since_sequence: 2, last_sequence: 2, thread_total: 2, history_start_sequence: 2, items: [] }] },
    "git-log-only": { git: { log: { commits: [{ hash: "new-commit" }], newest: "new-commit" } } },
    "tasks-invalidation": { tasks: { task_ids: ["new-task"] } },
    "files-root": { files: { root: { path: "", entries: [{ name: "new-file" }] } } },
    "files-paths": { files: { paths: ["new-file"] } },
    "files-truncated": { files: { truncated: true } },
    "terminals-only": { terminals: { tabs: [{ term_id: "new-tab" }] } },
  })[variant];
  const cleanupRecord = {
    state: ["row", ""], thread: ["thread", "ag-new"], git: ["log", ""],
    tasks: ["tracker-tasks", ""], files: ["tree", ""], terminals: ["terminals", ""],
  };
  const cleanupTask = () => trackerTask({ id: "new-task", project_id: "new-owner" });
  // TaskView omits false watched and absent floors on the wire; full cache
  // observations decode exactly these defaults (trackerCache.taskFactsSource).
  const decodedCleanupTask = () => ({ ...cleanupTask(), watched: false, read_through: null, dismissed_through: null });
  const assertCleanupValue = (kind, variant, value) => {
    const field = { state: "branch", thread: "items", git: "commits", tasks: "tasks", files: "entries", terminals: "tabs" }[kind];
    const expected = {
      "state-only": "new-branch", "thread-append": [cleanupMessage(1), cleanupMessage(2), cleanupMessage(3)],
      "thread-trim": [cleanupMessage(2)], "git-log-only": [{ hash: "new-commit" }],
      "tasks-invalidation": [decodedCleanupTask()],
      "files-root": [{ name: "new-file" }], "files-paths": [{ name: "new-file" }], "files-truncated": [{ name: "new-file" }],
      "terminals-only": [{ term_id: "new-tab" }],
    }[variant];
    const publicValue = kind === "tasks"
      ? value?.tasks?.map(({ __task_content_cache: _content, __task_watch_cache: _watch, ...task }) => task) : value?.[field];
    expect(publicValue).toEqual(expected);
    if (kind === "tasks") {
      const task = value.tasks[0];
      expect(task.__task_watch_cache).toMatchObject({
        scope: { deviceId: "dev-1", projectId: "new-owner" }, taskId: "new-task", source: "read", uncertain: false,
        lineage: [["watched", true, false], ["watch_started_after", false, undefined]],
      });
      expect(task.__task_watch_cache.observed_read_order).toBeGreaterThan(0);
    }
  };

  it.each(Object.entries(cleanupPushCases).flatMap(([kind, variants]) => variants.map((variant) => [kind, variant])))
    ("keeps %s / %s data newer than the held board snapshot", async (kind, variant) => {
      await boot([branchItem()]);
      // This owner (and, for tasks, this project) is deliberately absent from
      // the captured board/project lists. Known owners conceal cleanup races.
      await cache.writeCached({ deviceId: "dev-1", entityId: "new-owner", kind: "row" }, branchItem({ run_id: "new-owner" }));
      await cache.writeCached({ deviceId: "dev-1", entityId: "new-owner", kind: "thread", sub: "ag-new" }, {
        thread_id: "t-new", thread_generation_revision: 1, deliveredSequence: 2, items: [cleanupMessage(1), cleanupMessage(2)], total: 2,
      });
      await cache.writeCached({ deviceId: "dev-1", entityId: "new-owner", kind: "tree" }, { path: "", entries: [] });
      if (kind === "tasks") {
        const serializedTask = JSON.parse(JSON.stringify(cleanupTask()));
        expect(serializedTask).toEqual(cleanupTask());
        expect(serializedTask).not.toHaveProperty("watched");
        expect(serializedTask).not.toHaveProperty("read_through");
        expect(serializedTask).not.toHaveProperty("dismissed_through");
      }
      script["tasks.list"] = () => ({ tasks: [cleanupTask()] });
      script["fs.tree"] = () => ({ path: "", entries: [{ name: "new-file" }] });
      const held = holdNextRead("board.list");
      const refresh = sync.syncDevice("dev-1", "mutation");
      await held.reading;
      const inbox = ["state", "thread", "tasks"].includes(kind);
      const watcher = registeredWatchers.find((watcher) => watcher.id === (inbox ? "s-inbox" : "s-background") && !watcher.disposed);
      await watcher.onChanges([{ entity_id: "new-owner", ...cleanupPayload(variant) }]);
      const record = () => read("new-owner", ...cleanupRecord[kind]);
      const expected = (await record())?.value;
      assertCleanupValue(kind, variant, expected);
      held.release();
      expect(await refresh).toBe(true);
      expect((await record())?.value).toEqual(expected);
    });

  it("repairs late background coverage without unrelated lists or tasks", async () => {
    await boot([branchItem()]);
    const held = holdNextRead("git.status");
    const first = sync.syncDevice("dev-1");
    await held.reading;
    const joined = sync.syncDevice("dev-1", "subscription-background");
    held.release();
    expect(await Promise.all([first, joined])).toEqual([true, true]);
    expect(calls("board.list")).toHaveLength(2);
    expect(calls("tasks.list")).toHaveLength(2);
    expect(calls("git.status")).toHaveLength(3);
  });

  it("leaves inbox reads still ahead to the current pass when coverage lands", async () => {
    await boot([branchItem()], { name: "branch", deviceId: "dev-1", projectId: "p1", branch: "build/login" });
    const held = holdNextRead("git.status");
    const first = sync.syncDevice("dev-1");
    await held.reading;
    const joined = sync.syncDevice("dev-1", "subscription-inbox");
    held.release();
    expect(await Promise.all([first, joined])).toEqual([true, true]);
    expect(calls("board.list")).toHaveLength(3);
    expect(calls("git.status")).toHaveLength(2);
    expect(calls("tasks.list")).toHaveLength(2);
  });

  it("does not turn a read-state request before greeting into a sync pass", async () => {
    let greet;
    contexts.get("dev-1").greeted = new Promise((resolve) => { greet = resolve; });
    board = [branchItem()];
    sync.startCacheSync();
    const requested = sync.syncDevice("dev-1", "read-state");
    greet();
    expect(await requested).toBe(true);
    await passesSettled(sync, "dev-1");
    expect(calls("board.list")).toHaveLength(2);
  });

  it("preserves earlier background gap history across an inbox-only successor", async () => {
    let head = "before";
    script["git.status"] = () => ({ head, status_key: head, files: [] });
    await boot([branchItem()]);
    await sync.syncDevice("dev-1", "read-state");
    const before = { lists: calls("board.list").length, tasks: calls("tasks.list").length };
    head = "after";
    for (const listener of subscriptionHeldListeners) listener("dev-1", "s-background");
    await passesSettled(sync, "dev-1");
    expect((await read("run-1", "status")).value.head).toBe("after");
    expect(calls("board.list")).toHaveLength(before.lists);
    expect(calls("tasks.list")).toHaveLength(before.tasks);
  });

  it("discovers new inbox work during scoped coverage repair without repeating old checkout work", async () => {
    await boot([branchItem()], { name: "branch", deviceId: "dev-1", projectId: "p1", branch: "build/login" });
    const held = holdNextRead("git.status");
    const first = sync.syncDevice("dev-1");
    await held.reading;
    board = [...board, branchItem({ run_id: "run-2", worktree_id: "wt-2", branch: "build/new",
      agents: [{ id: "new-worker", conversation_id: "new-conversation", thread_id: "new-thread" }] })];
    script["thread.page"] = () => ({ thread_id: "new-thread", items: [{ type: "message",
      data: { id: "new-message", sequence: 1, role: "user", body: "discovered" } }], has_more: false });
    for (const listener of subscriptionHeldListeners) listener("dev-1", "s-inbox");
    held.release();
    await first;
    await passesSettled(sync, "dev-1");
    expect(paramsOf("git.status").filter((params) => params.run_id === "run-1")).toHaveLength(2);
    expect(paramsOf("git.status").filter((params) => params.run_id === "run-2")).toHaveLength(1);
    expect(paramsOf("thread.page").filter((params) => params.thread_id === "new-thread")).toHaveLength(1);
    expect((await read("run-2", "thread", "new-conversation")).value.items[0].data.body).toBe("discovered");
    expect(calls("tasks.list")).toHaveLength(2);
  });

  it("keeps the connection ring continuous while late inbox coverage repairs only observed reads", async () => {
    board = [branchItem()];
    App.route = { name: "branch", deviceId: "dev-1", projectId: "p1", branch: "build/login" };
    const ring = [];
    const unsubscribe = sync.subscribeConnectionSync((active) => ring.push(active));
    const held = holdNextRead("git.status");
    sync.startCacheSync();
    await held.reading;
    for (const listener of subscriptionHeldListeners) listener("dev-1", "s-inbox");
    held.release();
    await passesSettled(sync, "dev-1");
    await settle();
    expect(ring).toEqual([false, true, false]);
    expect(calls("board.list")).toHaveLength(2);
    expect(calls("git.status")).toHaveLength(1);
    expect(calls("tasks.list")).toHaveLength(1);
    unsubscribe();
  });

  it("reads a replacement generation discovered by a scoped inbox repair", async () => {
    const agent = { id: "worker", conversation_id: "conversation", thread_id: "old-thread", thread_generation_revision: 1 };
    script["thread.page"] = (params) => ({ thread_id: params.thread_id, thread_last_sequence: 1,
      items: [{ type: "message", data: { id: params.thread_id, sequence: 1, role: "user", body: params.thread_id } }], has_more: false });
    await boot([branchItem({ agents: [agent] })], { name: "branch", deviceId: "dev-1", projectId: "p1", branch: "build/login" });
    const held = holdNextRead("git.status");
    const first = sync.syncDevice("dev-1");
    await held.reading;
    board = [branchItem({ agents: [{ ...agent, thread_id: "new-thread", thread_generation_revision: 2 }] })];
    for (const listener of subscriptionHeldListeners) listener("dev-1", "s-inbox");
    held.release();
    await first;
    await passesSettled(sync, "dev-1");
    expect(paramsOf("thread.page").filter((params) => params.thread_id === "new-thread")).toHaveLength(1);
    expect((await read("run-1", "thread", "conversation")).value).toMatchObject({ thread_id: "new-thread", thread_generation_revision: 2 });
  });

  it("warms a new project's roster, workers and tasks discovered by list-only repair", async () => {
    projectWorkersSupported = true;
    await cache.writeCached({ deviceId: "dev-1", entityId: "", kind: "project-agents-support" }, { projectWorkers: true });
    let projects = [{ project_id: "p1", name: "build" }];
    script["project.list"] = () => ({ projects });
    const agents = [{ id: "pin-2", conversation_id: "pin-conversation", thread_id: "pin-thread" },
      { id: "worker-2", conversation_id: "worker-conversation", thread_id: "worker-thread" }];
    script["agent.list"] = () => ({ entity_id: "owner-2", pinned_agent_id: "pin-2", agents });
    script["thread.page"] = (params) => ({ thread_id: params.thread_id, items: [], has_more: false });
    await boot([branchItem()], { name: "branch", deviceId: "dev-1", projectId: "p1", branch: "build/login" });
    const held = holdNextRead("git.status");
    const first = sync.syncDevice("dev-1");
    await held.reading;
    projects = [...projects, { project_id: "p2", name: "new", entity_id: "owner-2" }];
    board = [...board, { entity_id: "owner-2", project_id: "p2", agents: [agents[0]] }];
    for (const listener of subscriptionHeldListeners) listener("dev-1", "s-inbox");
    held.release();
    await first;
    await passesSettled(sync, "dev-1");
    expect(paramsOf("agent.list")).toContainEqual({ entity_id: "owner-2", include_project_workers: true });
    expect(paramsOf("thread.page").filter((params) => params.thread_id === "worker-thread")).toHaveLength(1);
    expect(paramsOf("tasks.list").filter((params) => params.project_id === "p2")).toHaveLength(1);
    expect(paramsOf("tasks.list").filter((params) => params.project_id === "p1")).toHaveLength(2);
    expect(paramsOf("git.status").filter((params) => params.run_id === "run-1")).toHaveLength(2);
  });

  it("reads a mutation made after project.list in one non-overlapping follow-up", async () => {
    let gitEnabled = false;
    script["project.list"] = () => ({ projects: [{ project_id: "p1", name: "build", git_enabled: gitEnabled }] });
    await boot([branchItem()]);
    const before = bridge.call.mock.calls.length;
    const held = holdNextRead("git.status");
    const first = sync.syncDevice("dev-1");
    await held.reading;
    expect((await read("", "projects")).value[0].git_enabled).toBe(false);

    // project.init_git can complete while a later read of this pass is out.
    // The pass has already observed the old project, so a refresh must read
    // project.list again after it finishes.
    gitEnabled = true;
    const refreshed = sync.syncDevice("dev-1");
    expect(calls("board.list")).toHaveLength(2);
    held.release();
    await Promise.all([first, refreshed]);

    expect((await read("", "projects")).value[0].git_enabled).toBe(true);
    expect(calls("board.list")).toHaveLength(3);
    const order = bridge.call.mock.calls.slice(before).map(([method]) => method);
    const followUp = order.lastIndexOf("board.list");
    expect(order.indexOf("tasks.list")).toBeLessThan(followUp);
    expect(order.filter((method) => method === "tasks.list")).toHaveLength(2);
  });

  it("coalesces three same-session refreshes into one follow-up", async () => {
    await boot([branchItem()]);
    const held = holdNextRead("git.status");
    const first = sync.syncDevice("dev-1");
    await held.reading;

    const refreshes = Array.from({ length: 3 }, () => sync.syncDevice("dev-1"));
    expect(calls("board.list")).toHaveLength(2);
    held.release();
    expect(await Promise.all([first, ...refreshes])).toEqual([true, true, true, true]);
    expect(calls("board.list")).toHaveLength(3);
    expect(calls("git.status")).toHaveLength(3);
  });

  it("runs the queued follow-up after the current board read fails", async () => {
    await boot([branchItem()]);
    const held = holdNextRead("board.list", () => null);
    const first = sync.syncDevice("dev-1");
    await held.reading;

    let refreshSettled = false;
    const refreshed = sync.syncDevice("dev-1").then((result) => {
      refreshSettled = true;
      return result;
    });
    const followUp = holdNextRead("git.status");
    held.release();
    expect(await first).toBe(false);
    await followUp.reading;
    expect(refreshSettled).toBe(false);
    expect(calls("board.list")).toHaveLength(3);

    followUp.release();
    expect(await refreshed).toBe(true);
    expect(calls("board.list")).toHaveLength(3);
    expect(calls("git.status")).toHaveLength(2);
  });

  it("coalesces asks during the follow-up and waits for the third pass's result", async () => {
    await boot([branchItem()]);
    const held = holdNextRead("git.status");
    const first = sync.syncDevice("dev-1");
    await held.reading;
    const refreshed = sync.syncDevice("dev-1");
    const followUp = holdNextRead("git.status");
    held.release();
    expect(await first).toBe(true);
    await followUp.reading;

    const settled = [];
    const refreshes = Array.from({ length: 3 }, (_, index) =>
      sync.syncDevice("dev-1").then((result) => {
        settled.push(index);
        return result;
      }));
    // A distinct false result proves these asks wait for the pass they
    // requested, rather than returning the successful follow-up's answer.
    const third = holdNextRead("board.list", () => null);
    expect(calls("board.list")).toHaveLength(3);
    followUp.release();
    expect(await refreshed).toBe(true);
    await third.reading;
    expect(settled).toEqual([]);
    expect(calls("board.list")).toHaveLength(4);

    third.release();
    expect(await Promise.all(refreshes)).toEqual([false, false, false]);
    expect(calls("board.list")).toHaveLength(4);
    expect(calls("git.status")).toHaveLength(3);
  });

  it("coalesces late subscription coverage with an explicit refresh", async () => {
    await boot([branchItem()]);
    const held = holdNextRead("git.status");
    const first = sync.syncDevice("dev-1");
    await held.reading;

    const refreshed = sync.syncDevice("dev-1");
    for (const listener of subscriptionHeldListeners) {
      listener("dev-1", "s-inbox");
      listener("dev-1", "s-background");
    }
    const followUp = holdNextRead("git.status");
    held.release();
    await followUp.reading;
    expect(calls("board.list")).toHaveLength(3);
    followUp.release();
    expect(await Promise.all([first, refreshed])).toEqual([true, true]);
    expect(sync.passInFlight("dev-1")).toBeNull();
    expect(calls("board.list")).toHaveLength(3);
  });

  it("discards the queued refresh and sends no remaining reads after stop", async () => {
    await boot([branchItem({ agents: [{ id: "ag-1" }] })]);
    const held = holdNextRead("git.status");
    const first = sync.syncDevice("dev-1");
    await held.reading;
    const refreshed = sync.syncDevice("dev-1");
    const beforeStop = bridge.call.mock.calls.length;

    sync.stopCacheSync();
    held.release();
    expect(await Promise.all([first, refreshed])).toEqual([false, false]);
    expect(bridge.call.mock.calls.slice(beforeStop)).toEqual([]);
    expect(calls("board.list")).toHaveLength(2);
  });

  it("reads a fresh diff after stop/start while the old same-session read waits for idle", async () => {
    await boot([branchItem()]);
    await cache.deleteCached([{ deviceId: "dev-1", entityId: "run-1", kind: "diff" }]);
    const before = calls("run.diff").length;
    const idle = [];
    let queuedIdle;
    const waitingForIdle = new Promise((resolve) => { queuedIdle = resolve; });
    globalThis.requestIdleCallback = (callback) => {
      idle.push(callback);
      queuedIdle();
    };

    const requests = await import("../src/core/readRequests.js");
    const coordinatedRead = requests.coordinatedRead;
    let coordinatedDiffs = 0;
    let restartedDiff;
    const restartReachedDiff = new Promise((resolve) => { restartedDiff = resolve; });
    const reader = vi.spyOn(requests, "coordinatedRead").mockImplementation((request) => {
      const pending = coordinatedRead(request);
      if (request.key.includes("run.diff")) {
        coordinatedDiffs += 1;
        if (coordinatedDiffs === 2) restartedDiff();
      }
      return pending;
    });

    try {
      const first = sync.syncDevice("dev-1");
      await waitingForIdle;
      expect(calls("run.diff")).toHaveLength(before);
      sync.stopCacheSync();

      // Start the lifetime before putting its device back, so this explicit
      // pass owns the restart and gives the test a promise for all its writes.
      const context = contexts.get("dev-1");
      contexts.delete("dev-1");
      sync.startCacheSync();
      contexts.set("dev-1", context);
      script["run.diff"] = () => ({ diff_key: "after-restart", files: [{ path: "fresh.js" }] });
      const restarted = sync.syncDevice("dev-1");
      await restartReachedDiff;
      expect(calls("run.diff")).toHaveLength(before);

      for (const callback of idle.splice(0)) callback();
      expect(await Promise.all([first, restarted])).toEqual([false, true]);
      expect(calls("run.diff").slice(before)).toHaveLength(1);
      expect((await read("run-1", "diff"))?.value).toMatchObject({
        diff_key: "after-restart", files: [{ path: "fresh.js" }],
      });
    } finally {
      reader.mockRestore();
    }
  });

  it("discards the old session's queued refresh when its replacement asks", async () => {
    await boot([branchItem()]);
    const held = holdNextRead("git.status");
    const first = sync.syncDevice("dev-1");
    await held.reading;
    const refreshed = sync.syncDevice("dev-1");

    contexts.get("dev-1").session = { device: "dev-1", again: true };
    const replacement = sync.syncDevice("dev-1");
    expect(calls("board.list")).toHaveLength(2);
    held.release();
    expect(await Promise.all([first, refreshed, replacement])).toEqual([false, false, true]);
    expect(calls("board.list")).toHaveLength(3);
    expect(calls("git.status")).toHaveLength(3);
  });
});

// One machine, two sessions: the pass out belongs to the session that started
// it, and a reconnect is a different machine's answer — possibly a different
// bridge. The reader's whole app is behind this, because the subscriptions are
// the last step of a pass: a device whose pass never finishes hears nothing
// pushed and reads nothing until something else asks.
describe("a pass that is still out when the next session lands", () => {
  /** Hold one board answer, with a signal that the first pass reached it. */
  const holdCurrentPass = async () => {
    let boardAsked;
    const reading = new Promise((resolve) => { boardAsked = resolve; });
    let release;
    const held = new Promise((resolve) => { release = () => resolve({ items: [] }); });
    script["board.list"] = () => {
      delete script["board.list"];
      boardAsked();
      return held;
    };
    sync.startCacheSync();
    const first = sync.passInFlight("dev-1");
    expect(first).not.toBeNull();
    await reading;
    return { first, release };
  };

  it("does not start a waiting replacement session after sync stops", async () => {
    const held = await holdCurrentPass();
    const replacementRpc = vi.fn(async (method, params) => answer(method, params));
    registerDevice("dev-1", replacementRpc);
    const replacement = sync.syncDevice("dev-1");

    sync.stopCacheSync();
    const beforeRelease = bridge.call.mock.calls.slice();
    held.release();
    const results = await Promise.all([held.first, replacement]);

    expect(replacementRpc).not.toHaveBeenCalled();
    expect(bridge.call.mock.calls).toEqual(beforeRelease);
    expect(results).toEqual([false, false]);
    expect(sync.passInFlight("dev-1")).toBeNull();
  });

  it("does not move a waiting replacement request onto a later session", async () => {
    const held = await holdCurrentPass();
    const replacementRpc = vi.fn(async (method, params) => answer(method, params));
    registerDevice("dev-1", replacementRpc);
    const replacement = sync.syncDevice("dev-1");
    const currentRpc = vi.fn(async (method, params) => answer(method, params));
    registerDevice("dev-1", currentRpc);

    held.release();
    const results = await Promise.all([held.first, replacement]);

    expect(replacementRpc).not.toHaveBeenCalled();
    expect(currentRpc).not.toHaveBeenCalled();
    expect(results).toEqual([false, false]);
    expect(sync.passInFlight("dev-1")).toBeNull();
    expect(await sync.syncDevice("dev-1")).toBe(true);
    expect(currentRpc.mock.calls.filter(([method]) => method === "board.list")).toHaveLength(1);
  });

  it("keeps a waiting replacement canceled after sync restarts", async () => {
    const held = await holdCurrentPass();
    const replacementRpc = vi.fn(async (method, params) => answer(method, params));
    registerDevice("dev-1", replacementRpc);
    const replacement = sync.syncDevice("dev-1");

    sync.stopCacheSync();
    sync.startCacheSync();
    const restarted = sync.passInFlight("dev-1");
    expect(restarted).not.toBeNull();
    expect(await restarted).toBe(true);
    const beforeRelease = replacementRpc.mock.calls.slice();
    held.release();
    const results = await Promise.all([held.first, replacement]);

    expect(replacementRpc.mock.calls).toEqual(beforeRelease);
    expect(results).toEqual([false, false]);
    expect(sync.passInFlight("dev-1")).toBeNull();
  });

  /** A pass that has reached the board and is waiting on a bridge that has
   *  stopped answering — a radio that went away mid-read. */
  const stallTheBoard = () => {
    let release;
    script["board.list"] = () => new Promise((resolve) => { release = () => resolve({ items: board }); });
    return () => release?.();
  };

  it("runs for the new session once the stalled one is done, rather than dropping it", async () => {
    const release = stallTheBoard();
    board = [branchItem()];
    sync.startCacheSync();
    await settle();
    expect(calls("board.list")).toHaveLength(1);

    // The reconnect lands while the first pass is still waiting on the wire.
    contexts.get("dev-1").session = { device: "dev-1", again: true };
    stateListeners.forEach((fn) => fn());
    await settle();

    script = {};
    release();
    await settle();

    // The new session got its own pass — and with it the subscriptions, which
    // are what the reader hears everything through.
    expect(calls("board.list")).toHaveLength(2);
    expect(registeredWatchers.map((watcher) => watcher.id)).toEqual(["s-inbox", "s-background"]);
    expect(paramsOf("thread.page")).toHaveLength(0); // the agentless row has no conversation
  });

  it("stands the stalled pass down rather than letting it write for a session that has gone", async () => {
    const release = stallTheBoard();
    board = [branchItem({ agents: [{ id: "ag-1" }] })];
    sync.startCacheSync();
    await settle();

    contexts.get("dev-1").session = { device: "dev-1", again: true };
    stateListeners.forEach((fn) => fn());
    await settle();

    script = {};
    release();
    await settle();

    // The superseded pass answered its board and stopped there: every read
    // past the lists belongs to the session that is actually on the wire.
    expect(calls("board.list")).toHaveLength(2);
    expect(calls("git.status")).toHaveLength(1);
  });

  it("starts a restored session's baseline when its old board read never answers", async () => {
    const before = branchItem({ agents: [{ id: "ag-before" }] });
    let release;
    script["board.list"] = () => new Promise((resolve) => { release = () => resolve({ items: [before] }); });
    board = [before];
    sync.startCacheSync();
    await settle();
    expect(calls("board.list")).toHaveLength(1);

    // The restored greeting belongs to the same session. The old bridge's
    // board call is still out and may never answer at all.
    const session = contexts.get("dev-1").session;
    board = [branchItem({ agents: [{ id: "ag-after" }] })];
    script = {};
    const refreshed = sync.syncRestoredDevice("dev-1", session);
    await refreshed;
    await settle();

    expect(calls("board.list")).toHaveLength(2);
    expect((await read("run-1", "row"))?.value?.agents).toEqual([{ id: "ag-after" }]);
    release();
    await settle();
    expect((await read("run-1", "row"))?.value?.agents).toEqual([{ id: "ag-after" }]);
  });

  it("does not write an old agent surface after the restored pass observed a newer one", async () => {
    const agent = (generation, goal) => ({
      id: "ag-1", surface_session_generation: generation, surfaces: { goal },
    });
    board = [branchItem({ agents: [agent("gen-before", "before")] })];
    const originalRead = cache.readCached;
    let release;
    const surfaceRead = vi.spyOn(cache, "readCached").mockImplementation((address) => {
      if (address.kind === "surfaces" && address.entityId === "run-1") {
        surfaceRead.mockRestore();
        return new Promise((resolve) => { release = () => resolve(undefined); });
      }
      return originalRead(address);
    });
    sync.startCacheSync();
    await settle();
    expect(release).toBeTypeOf("function");

    board = [branchItem({ agents: [agent("gen-after", "after")] })];
    await sync.syncRestoredDevice("dev-1", contexts.get("dev-1").session);
    await settle();
    expect((await read("run-1", "surfaces", "ag-1"))?.value?.surfaces?.goal).toBe("after");

    release();
    await settle();
    expect((await read("run-1", "surfaces", "ag-1"))?.value?.surfaces?.goal).toBe("after");
  });

  it("does not fold a restored task list behind the old path's unanswered read", async () => {
    let release;
    script["tasks.list"] = () => new Promise((resolve) => { release = () => resolve({ tasks: [{ id: "old" }] }); });
    board = [branchItem()];
    sync.startCacheSync();
    await settle();
    expect(calls("tasks.list")).toHaveLength(1);

    script = {};
    await sync.syncRestoredDevice("dev-1", contexts.get("dev-1").session);
    await settle();
    expect(calls("tasks.list")).toHaveLength(2);
    expect(registeredWatchers.map((watcher) => watcher.id)).toContain("s-inbox");
    expect((await read("p1", "tracker-tasks"))?.value?.tasks).toEqual([]);

    release();
    await settle();
    expect(calls("tasks.list")).toHaveLength(2);
    expect((await read("p1", "tracker-tasks"))?.value?.tasks).toEqual([]);
  });

  it("does not share a restored diff read with the old path's unanswered request", async () => {
    let release;
    script["run.diff"] = () => new Promise((resolve) => { release = () => resolve({ diff_key: "old", patch: "old" }); });
    board = [branchItem()];
    sync.startCacheSync();
    await called(bridge.call, () => calls("run.diff").length > 0);
    expect(calls("run.diff")).toHaveLength(1);

    script = {};
    await sync.syncRestoredDevice("dev-1", contexts.get("dev-1").session);
    await settle();
    expect(calls("run.diff")).toHaveLength(2);
    expect((await read("run-1", "diff"))?.value?.diff_key).toBe("d1");

    release();
    await settle();
    expect((await read("run-1", "diff"))?.value?.diff_key).toBe("d1");
  });

  it("ignores a late diff read started by a push on the old path", async () => {
    await boot([branchItem()], { name: "branch", deviceId: "dev-1", projectId: "p1", branch: "build/login" });
    let release;
    script["run.diff"] = () => new Promise((resolve) => { release = () => resolve({ diff_key: "old", patch: "old" }); });
    const active = registeredWatchers.find((watcher) => watcher.id === "s-active" && !watcher.disposed);
    active.onChanges([{ entity_id: "run-1", git: { diff: null } }]);
    await settle();
    expect(calls("run.diff")).toHaveLength(2); // boot and the old push

    await cache.deleteCached([{ deviceId: "dev-1", entityId: "run-1", kind: "diff" }]);
    script = {};
    await sync.syncRestoredDevice("dev-1", contexts.get("dev-1").session);
    await settle();
    expect((await read("run-1", "diff"))?.value?.diff_key).toBe("d1");

    release();
    await settle();
    expect((await read("run-1", "diff"))?.value?.diff_key).toBe("d1");
  });

  it("ignores an old status push paused before its row read when the restored baseline lands", async () => {
    await boot([branchItem()], { name: "branch", deviceId: "dev-1", projectId: "p1", branch: "build/login" });
    const heldRow = await read("run-1", "row");
    const originalRead = cache.readCached;
    let release;
    const rowRead = vi.spyOn(cache, "readCached").mockImplementation((address) => {
      if (address.entityId === "run-1" && address.kind === "row") {
        rowRead.mockRestore();
        return new Promise((resolve) => { release = () => resolve(heldRow); });
      }
      return originalRead(address);
    });
    const active = registeredWatchers.find((watcher) => watcher.id === "s-active" && !watcher.disposed);
    active.onChanges([{ entity_id: "run-1", git: { status: { head: "old-push" } } }]);
    await settle();
    expect(release).toBeTypeOf("function");

    script["git.status"] = () => ({ head: "restored-baseline", status_key: "restored" });
    await sync.syncRestoredDevice("dev-1", contexts.get("dev-1").session);
    await settle();
    expect((await read("run-1", "status"))?.value?.head).toBe("restored-baseline");

    release();
    await settle();
    expect((await read("run-1", "status"))?.value?.head).toBe("restored-baseline");
  });

  // The greeting settles when the bridge answers, when the session dies, or
  // when a newer session arms its own. A session whose transport is up and
  // whose bridge says nothing settles none of those.
  it("stands down when the greeting never settles, leaving the device askable again", async () => {
    contexts.get("dev-1").greeted = new Promise(() => {});
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      board = [branchItem()];
      sync.startCacheSync();
      await settle();
      expect(bridge.call).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(sync.GREETING_WAIT_MS);
      await settle();
      expect(bridge.call).not.toHaveBeenCalled(); // it gave up rather than asking blind

      // And the device is not poisoned: the greeting landing is an
      // announcement, and the pass behind it reads the machine.
      contexts.get("dev-1").greeted = Promise.resolve();
      stateListeners.forEach((fn) => fn());
      await settle();
      expect(calls("board.list")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("every device answers for itself", () => {
  // RPC quietness on dev-1 cannot prove either device's cache writes and
  // evictions have landed. Wait for each device's own pass to finish.
  const finishDevices = () => Promise.all([...contexts.keys()].map((deviceId) => passesSettled(sync, deviceId)));

  it("reads each device through its own caller and writes under its own id", async () => {
    const second = vi.fn(async (method, params) =>
      method === "git.log" ? { commits: [{ hash: "other" }], newest: "other" } : answer(method, params));
    registerDevice("dev-2", second);
    board = [branchItem()];
    sync.startCacheSync();
    await finishDevices();
    expect((await read("run-1", "log")).value.commits[0].hash).toBe("c1");
    expect(
      (await cache.readCached({ deviceId: "dev-2", entityId: "run-1", kind: "log" })).value.commits[0].hash,
    ).toBe("other");
  });

  it("evicts within one device only what that device's board stopped naming", async () => {
    registerDevice("dev-2", vi.fn(async (method, params) => answer(method, params)));
    await cache.writeCached({ deviceId: "dev-1", entityId: "run-9", kind: "status" }, {});
    await cache.writeCached({ deviceId: "dev-2", entityId: "run-9", kind: "status" }, {});
    board = [branchItem({ branch: "b9", run_id: "run-9", worktree_id: "wt-9" })];
    // dev-1 is asked for a board that no longer names run-9; dev-2's does.
    bridge.call = vi.fn(async (method, params) =>
      method === "board.list" ? { items: [branchItem()] } : answer(method, params));
    sync.startCacheSync();
    await finishDevices();
    expect(await cache.readCached({ deviceId: "dev-1", entityId: "run-9", kind: "status" })).toBeUndefined();
    expect(await cache.readCached({ deviceId: "dev-2", entityId: "run-9", kind: "status" })).toBeTruthy();
  });
});

// Every project's task list, read on every pass for the same reason its own
// conversation is: the Tasks tab offers itself the moment the reader opens a
// project, and a project holds no work that finishes, so it never ages into
// Recent to be rescued by being routed to.
describe("every project's tasks", () => {
  const tasksOf = (projectId) => read(projectId, "tracker-tasks");

  it("reads the list of every project the device lists", async () => {
    script["project.list"] = () => ({ projects: [{ project_id: "p1" }, { project_id: "p2" }] });
    await boot([]);
    expect(paramsOf("tasks.list")).toEqual([{ project_id: "p1" }, { project_id: "p2" }]);
  });

  // Not only when routed, and with no work item in the project at all.
  it("reads a project nobody has cut a workspace in", async () => {
    script["tasks.list"] = () => ({ tasks: [{ id: "task-1", number: 12, status: "backlog" }] });
    await boot([]);
    expect((await tasksOf("p1")).value.tasks.map((one) => one.number)).toEqual([12]);
  });

  // The tab's filters are `tasks.list` params of their own; a record already
  // narrowed would be missing whatever the next filter is about to ask for.
  it("asks for the whole list, narrowed by nothing", async () => {
    await boot([]);
    expect(paramsOf("tasks.list")).toEqual([{ project_id: "p1" }]);
  });

  // #129: the Tasks tab weighs this list against its own filtered answer by
  // when each was asked, and this read is large enough to land well after.
  it("stamps the list with when it was asked, not when it landed", async () => {
    script["tasks.list"] = () => new Promise((resolve) => setTimeout(() => resolve({ tasks: [] }), 50));
    await boot([]);
    await vi.waitFor(async () => expect(await tasksOf("p1")).toBeTruthy());
    const landed = await tasksOf("p1");
    expect(landed.value.read_order).toBeLessThan(landed.at - 25);
  });

  it("holds the project's columns beside its tasks", async () => {
    await boot([]);
    expect((await tasksOf("p1")).value.columns).toEqual([{ id: "backlog", name: "Backlog" }]);
  });

  // The columns change with the project, not with a task.
  it("asks for the columns once and not again on the next pass", async () => {
    await boot([]);
    await sync.syncDevice("dev-1");
    await settle();
    expect(calls("tasks.columns")).toHaveLength(1);
    expect(calls("tasks.list")).toHaveLength(2);
  });

  // #495: task pages feed the inbox, so they land before unrelated checkout warming.
  it("reads task lists before unrelated workspace Git", async () => {
    await boot([branchItem()]);
    const order = bridge.call.mock.calls.map(([method]) => method);
    expect(order.indexOf("tasks.list")).toBeLessThan(order.indexOf("git.status"));
  });

  // A project holds records but is not a board row: the pass that drops what
  // the board stopped naming must not take them.
  it("keeps a listed project's tasks through the drop pass", async () => {
    await boot([branchItem()]);
    expect(await tasksOf("p1")).toBeTruthy();
    board = [];
    await sync.syncDevice("dev-1");
    await settle();
    expect(await tasksOf("p1")).toBeTruthy();
  });

  it("drops the tasks of a project the device has stopped listing", async () => {
    await boot([]);
    expect(await tasksOf("p1")).toBeTruthy();
    script["project.list"] = () => ({ projects: [{ project_id: "p2" }] });
    await sync.syncDevice("dev-1");
    await settle();
    expect(await tasksOf("p1")).toBeUndefined();
  });

  // #119: a busy project pushes every flush. Each push used to start its own
  // read of the whole list, all of them crossing the wire at once; a push
  // heard while that read is out now waits for it and reads once after it.
  it("reads a project's list once more after a burst of pushes, never alongside", async () => {
    await boot([]);
    const before = calls("tasks.list").length;
    const answers = [];
    script["tasks.list"] = () => new Promise((resolve) => answers.push(resolve));
    const inbox = registeredWatchers.find((watcher) => watcher.id === "s-inbox");
    const pushed = { entity_id: "p1", tasks: { task_ids: ["task-1"], truncated: false } };
    inbox.onChanges([pushed]);
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    for (let n = 0; n < 3; n += 1) inbox.onChanges([pushed]);
    expect(calls("tasks.list")).toHaveLength(before + 1);

    answers[0]({ tasks: [{ id: "task-1", number: 12, status: "done" }] });
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    expect(calls("tasks.list")).toHaveLength(before + 2);
    answers[1]({ tasks: [{ id: "task-1", number: 12, status: "done" }] });
    await vi.waitFor(async () =>
      expect((await tasksOf("p1")).value.tasks.map((one) => one.status)).toEqual(["done"]));
  });

  // A bridge that predates the tracker refuses both verbs; the tab falls back
  // to phase 1's five columns and nothing reaches the reader.
  it("writes nothing when the bridge does not serve the tracker", async () => {
    script["tasks.list"] = () => {
      throw new Error("unknown method");
    };
    await boot([]);
    expect(await tasksOf("p1")).toBeUndefined();
  });
});


describe("complete project worker roster synchronization", () => {
  const pin = { id: "project-pin", conversation_id: "pin-chat", watched: true };
  const worker = { id: "project-worker", conversation_id: "worker-chat", watched: true, project_role: "worker" };
  const roster = (agents) => ({ entity_id: "run-proj", pinned_agent_id: pin.id, agents });

  it("syncs cached exact worker histories on boot/reconnect and refreshes state/thread invalidations", async () => {
    projectWorkersSupported = true;
    await cache.writeCached({ deviceId: "dev-1", entityId: "", kind: "project-agents-support" }, { projectWorkers: true });
    script["project.list"] = () => ({ projects: [projectList] });
    script["thread.page"] = (params) => ({ items: [{ type: "message", data: { sequence: 1, id: params.agent_id, role: "agent", body: "cached history" } }], has_more: false });
    let agents = [worker, pin];
    script["agent.list"] = (params) => {
      expect(params).toEqual({ entity_id: "run-proj", include_project_workers: true });
      return roster(agents);
    };
    await boot([projectRow({ agents: [pin] })], { name: "project", deviceId: "dev-1", projectId: "p1", agent: worker.id });
    await passesSettled(sync, "dev-1");
    expect((await read("run-proj", "project-agents")).value).toEqual(roster(agents));
    expect(paramsOf("thread.page")).toContainEqual(expect.objectContaining({ entity_id: "run-proj", agent_id: worker.id }));
    expect((await read("run-proj", "thread", worker.conversation_id))?.value).toBeTruthy();
    const active = registeredWatchers.find((watcher) => watcher.id === "s-active" && !watcher.disposed);
    agents = [pin];
    active.onChanges([{ entity_id: "run-proj", state: projectRow({ agents: [pin] }) }]);
    await vi.waitFor(async () => expect((await read("run-proj", "project-agents")).value.agents).toEqual([pin]));
    agents = [{ ...worker, name: "Renamed worker" }, pin];
    active.onChanges([{ entity_id: "run-proj", thread: [{ agent_id: worker.id, conversation_id: worker.conversation_id, last_sequence: 0 }] }]);
    await vi.waitFor(async () => expect((await read("run-proj", "project-agents")).value.agents[0].name).toBe("Renamed worker"));
    const count = calls("agent.list").length;
    contexts.get("dev-1").session = { device: "dev-1", reconnect: true };
    stateListeners.forEach((fn) => fn());
    await vi.waitFor(() => expect(calls("agent.list").length).toBeGreaterThan(count));
    await passesSettled(sync, "dev-1");
  });

  it("marks sync-owned project roster refreshes as background work", async () => {
    projectWorkersSupported = true;
    const module = await import("../src/core/projectAgentsCache.js");
    const observe = vi.spyOn(module, "syncProjectAgents");
    script["project.list"] = () => ({ projects: [projectList] });
    script["agent.list"] = () => roster([pin]);
    try {
      await boot([projectRow({ agents: [pin] })]);
      await passesSettled(sync, "dev-1");
      expect(observe).toHaveBeenCalled();
      expect(observe.mock.calls.every(([options]) => options.background === true)).toBe(true);
    } finally { observe.mockRestore(); }
  });

  it("never requests complete rosters from an unsupported bridge", async () => {
    script["project.list"] = () => ({ projects: [projectList] });
    await boot([projectRow({ agents: [pin] })]);
    await passesSettled(sync, "dev-1");
    expect(calls("agent.list")).toHaveLength(0);
  });
});

describe("push queue lifetime ownership", () => {
  it("does not let an old terminal completion discard the new session's queued frames", async () => {
    await boot([branchItem(), branchItem({ run_id: "run-2", worktree_id: "wt-2", branch: "build/two" })]);
    const original = cache.writeCached;
    const releases = {}, started = new Set();
    const terminal = (term_id) => ({ tabs: [{ term_id }] });
    const writing = vi.spyOn(cache, "writeCached").mockImplementation(async (address, value) => {
      const term = value?.tabs?.[0]?.term_id;
      if (address.kind === "terminals" && ["old", "current"].includes(term)) {
        started.add(term);
        await new Promise((resolve) => { releases[term] = resolve; });
      }
      return original(address, value);
    });
    const inbox = registeredWatchers.find((watcher) => watcher.id === "s-inbox");
    let old, current, latest;
    try {
      old = inbox.onChanges([{ entity_id: "run-1", terminals: terminal("old"), files: { paths: ["changed.js"] } }]);
      await vi.waitFor(() => expect(started.has("old")).toBe(true));
      contexts.get("dev-1").session = { replacement: true };
      current = inbox.onChanges([{ entity_id: "run-2", terminals: terminal("current") }]);
      await vi.waitFor(() => expect(started.has("current")).toBe(true));
      latest = inbox.onChanges([{ entity_id: "run-2", terminals: terminal("latest") }]);
      expect(sync.pushWorkInFlight("dev-1").pending).toBe(1);
      releases.old(); await old;
      expect(sync.pushWorkInFlight("dev-1").pending).toBe(1);
      releases.current(); await Promise.all([current, latest]);
      expect((await read("run-2", "terminals")).value).toEqual(terminal("latest"));
    } finally {
      releases.old?.(); releases.current?.();
      await Promise.all([old, current, latest]); writing.mockRestore();
    }
  });
});

it.each([false, true])("keeps carried edits behind the paging floor (with a new reply: %s)", async (withReply) => {
  await boot([branchItem()]);
  const { createThreadCache } = await import("../src/core/thread.js");
  const sub = "gap-chat";
  const target = { deviceId: "dev-1", entityId: "run-1", kind: "thread", sub };
  const item = (sequence, body = `message ${sequence}`) => ({ type: "message", data: { id: `m-${sequence}`, role: "agent", sequence, body } });
  const items = Array.from({ length: 50 }, (_, index) => item(178 + index));
  await cache.writeCached(target, { items, olderItemsRemain: true, deliveredSequence: 227, thread_id: "gap-thread", thread_generation_revision: 1 });
  const edited = (sequence, updated_sequence) => ({
    type: "message", data: { ...item(sequence, `edited ${sequence}`).data, updated_sequence },
  });
  const visibleEdit = edited(180, 229);
  const carried = [edited(13, 228), ...(withReply ? [visibleEdit, item(230)] : [])];
  const last = withReply ? 230 : 228;
  const tip = { conversation_id: sub, thread_id: "gap-thread", thread_generation_revision: 1,
    since_sequence: 227, last_sequence: last, items: carried };
  await registeredWatchers.find((watcher) => watcher.id === "s-inbox").onChanges([{ entity_id: "run-1", thread: [tip] }]);

  const held = (await cache.readCached(target)).value;
  const pager = createThreadCache();
  pager.seedWindow(held);
  expect(pager.olderPageParam()).toEqual({ before_sequence: 178 });
  expect(pager.windowFloorSequence()).toBe(178);
  expect(held.deliveredSequence).toBe(last);
  if (withReply) expect(held.items).toContainEqual(visibleEdit);
  expect(held.items.map(({ data }) => data.sequence)).toEqual([...items.map(({ data }) => data.sequence), ...(withReply ? [230] : [])]);
});

it("writes the mounted conversation before sibling tips in the same entity", async () => {
  await boot([branchItem()]);
  for (const sub of ["cold", "open"]) await cache.writeCached({ deviceId: "dev-1", entityId: "run-1", kind: "thread", sub },
    { items: [], deliveredSequence: 0, activityDigests: [] });
  const visible = await import("../src/core/syncVisibleScopes.js");
  const stop = visible.registerSyncThread(() => ({ deviceId: "dev-1", entityId: "run-1", agentId: "open", conversationId: "open" }));
  const writes = vi.spyOn(cache, "mergeCachedAtomically");
  const tip = (agent_id) => ({ agent_id, conversation_id: agent_id, since_sequence: 0, last_sequence: 1,
    items: [{ type: "message", data: { id: `${agent_id}-1`, sequence: 1, role: "agent", body: agent_id } }] });
  try {
    await registeredWatchers.find((watcher) => watcher.id === "s-inbox").onChanges([{ entity_id: "run-1", thread: [tip("cold"), tip("open")] }]);
    expect(writes.mock.calls.filter(([address]) => address.kind === "thread").map(([address]) => address.sub)).toEqual(["open", "cold"]);
  } finally { stop(); writes.mockRestore(); }
});


describe("sync timing boundaries", () => {
  it("keeps an unfinished pass readable, then stamps its stages and end", async () => {
    const { syncDiagnostics } = await import("../src/core/syncDiagnostics.js");
    await cache.writeCached({ deviceId: "dev-1", entityId: "run-1", kind: "unread-body", sub: "private-path" }, { secret: "private-body" });
    let release;
    script["board.list"] = () => new Promise((resolve) => { release = resolve; });
    sync.startCacheSync();
    await called(bridge.call, () => calls("board.list").length > 0);
    const during = syncDiagnostics.report();
    expect(during.periods).toHaveLength(1);
    expect(during.periods[0].stop).toBeNull();
    expect(during.periods[0].passes[0].end).toBeNull();
    expect(during.periods[0].passes[0].stages).toContainEqual(expect.objectContaining({ stage: "lists", end: null }));
    release({ items: [branchItem({ agents: [{ id: "private-agent" }] })] });
    await passesSettled(sync, "dev-1");
    const after = syncDiagnostics.report().periods[0];
    expect(after.stop).toEqual(expect.any(Number));
    expect(after.passes[0].end).toEqual(expect.any(Number));
    expect(after.passes[0].selected.active).toBeGreaterThan(0);
    expect(after.passes[0].selected.heldBodies).toBeNull();
    expect(after.passes[0].snapshot.capture).toMatchObject({ captured: 0 });
    expect(after.passes[0].snapshot.drain).toMatchObject({ drained: 0 });
    expect(after.passes[0].stages.map(({ stage }) => stage)).toEqual(expect.arrayContaining(["greeting", "subscriptions", "lists", "selection", "foreground", "inbox", "background", "cleanup"]));
    expect(JSON.stringify(syncDiagnostics.report())).not.toMatch(/dev-1|run-1|build\/login|wt-1|private-path|private-body/);
  });
});


it("does not add a whole-device cache inventory for diagnostics", async () => {
  const original = cache.cachedAddresses;
  const selectionInventories = [];
  const inventory = vi.spyOn(cache, "cachedAddresses").mockImplementation((prefix) => {
    if (!Object.hasOwn(prefix, "entityId") && new Error().stack.includes("workspacesToRead")) selectionInventories.push(prefix);
    return original(prefix);
  });
  try {
    await boot([branchItem({ agents: [{ id: "private-agent" }] })]);
    expect(selectionInventories).toEqual([]);
    const { syncDiagnostics } = await import("../src/core/syncDiagnostics.js");
    expect(syncDiagnostics.report().periods[0].passes[0].selected.heldBodies).toBeNull();
  } finally { inventory.mockRestore(); }
});

it("starts the greeting before publishing its pass or notifying ring listeners", async () => {
  const events = [];
  const context = contexts.get("dev-1");
  const greeting = Promise.resolve();
  Object.defineProperty(context, "greeted", { get() {
    events.push(["greeting", Boolean(sync.passInFlight("dev-1"))]);
    return greeting;
  } });
  const stop = sync.subscribeConnectionSync((active) => { if (active) events.push(["ring"]); });
  try {
    await boot([]);
    expect(events[0]).toEqual(["greeting", false]);
    expect(events.findIndex(([kind]) => kind === "greeting")).toBeLessThan(events.findIndex(([kind]) => kind === "ring"));
  } finally { stop(); }
});

it("forwards foreground recovery immediately while another tab holds the sync lock", async () => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn(async () => undefined) } });
  const runtime = await import("../src/core/scopedSyncRuntime.js");
  const wake = vi.spyOn(runtime, "wakeScopedSync").mockResolvedValue([]);
  try {
    await boot([branchItem()]);
    wake.mockClear();
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(wake).toHaveBeenCalledWith("dev-1");
    expect(bridge.call).not.toHaveBeenCalled();
  } finally { wake.mockRestore(); vi.unstubAllGlobals(); }
});

const scopedAnswer = (extra) => ({ status: "ok", incarnation: "scoped-incarnation", bridge_epoch: "scoped-epoch", ...extra });
const configureScopedProject = (records = []) => {
  scopedSupported = true;
  script["sync.snapshot"] = () => scopedAnswer({ watermark: "1", cursor: "scoped-cursor", records });
  script["sync.changes"] = () => scopedAnswer({ head: "1", cursor: "scoped-cursor", changes: [] });
};

it("shares warm project columns across filters and wakes each task cursor once per hint", async () => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  configureScopedProject();
  deviceScopedSupported = true;
  const registry = await import("../src/core/scopedSyncRegistry.js");
  const { projectColumnsAddress } = await import("../src/core/projectColumnsCache.js");
  const scopes = [registry.projectSyncScope("p1"), registry.projectSyncScope("p1", { state: "open" })];
  const cursorFor = ({ filters }) => filters?.states ? "open-cursor" : "all-cursor";
  const counts = (scenario) => {
    const columns = calls("tasks.columns").length;
    const queries = calls("sync.changes").flatMap(([, { scope, cursor }]) =>
      scope.kind === "project_tasks" ? [cursor] : []);
    const device = calls("sync.changes").filter(([, { scope }]) => scope.kind === "device").length;
    console.info("task-refresh", scenario, JSON.stringify({ columns, queries, device }));
    expect.soft(columns, scenario).toBe(1);
    expect.soft(queries.sort(), scenario).toEqual(["all-cursor", "open-cursor"]);
    if (scenario !== "warm") expect.soft(device, scenario).toBe(1);
  };
  script["sync.snapshot"] = ({ scope }) => scopedAnswer({ watermark: "1", cursor: cursorFor(scope), records: [] });
  script["sync.changes"] = ({ cursor }) => scopedAnswer({ head: "1", cursor, changes: [] });
  script["tasks.columns"] = () => ({ columns: [{ id: "backlog", name: "Backlog" }] });
  await cache.writeCached(projectColumnsAddress("dev-1", "p1"), {
    columns: [{ id: "backlog", name: "Cached backlog" }], columns_read_order: 1,
  });
  sync.startCacheSync();
  const releases = [];
  try {
    await passesSettled(sync, "dev-1");
    bridge.call.mockClear();
    for (const scope of scopes) releases.push(registry.registerScopedSync({ deviceId: "dev-1", projectId: "p1", scope }));
    await vi.waitFor(() => expect(calls("sync.changes").filter(([, { scope }]) => scope.kind === "project_tasks")).toHaveLength(2));
    await settle();
    counts("warm");

    bridge.call.mockClear();
    document.dispatchEvent(new Event("visibilitychange"));
    await passesSettled(sync, "dev-1");
    await settle();
    counts("visibility");

    const inbox = registeredWatchers.find((watcher) => watcher.id === "s-inbox" && !watcher.disposed);
    const hint = (id) => inbox.onChanges([{ entity_id: "p1", tasks: { task_ids: [id] } }]);
    const address = projectColumnsAddress("dev-1", "p1");
    const columns = [{ id: "backlog", name: "Renamed" }, { id: "custom", name: "Added" }];
    bridge.call.mockClear();
    script["tasks.columns"] = () => ({ columns });
    await hint("changed-task");
    await vi.waitFor(async () => expect((await cache.readCached(address))?.value?.columns).toEqual(columns));
    await settle();
    counts("hint");

    const entityId = "run-mixed";
    await cache.writeCached({ deviceId: "dev-1", entityId, kind: "row" }, branchItem({ run_id: entityId }));
    bridge.call.mockClear();
    await inbox.onChanges([
      { entity_id: entityId, git: gitFact(pushedHead) },
      { entity_id: "p1", tasks: { task_ids: ["mixed-task"] } },
    ], () => true);
    await settle();
    counts("mixed frame");
    expect(calls("git.status")).toHaveLength(0);
    expect(calls("git.log")).toHaveLength(0);
    expect((await read(entityId, "status")).value.head).toBe(pushedHead);
    expect((await read(entityId, "log")).value.newest).toBe(pushedHead);

    bridge.call.mockClear();
    const next = [{ id: "custom", name: "Moved first" }, { id: "backlog", name: "Renamed again" }];
    let releaseColumns, releaseChanges;
    const heldColumns = new Promise((resolve) => { releaseColumns = resolve; });
    const heldChanges = new Promise((resolve) => { releaseChanges = resolve; });
    try {
      script["tasks.columns"] = () => heldColumns;
      script["sync.changes"] = async ({ cursor }) => {
        await heldChanges;
        return scopedAnswer({ head: "1", cursor, changes: [] });
      };
      await hint("first-task");
      await vi.waitFor(() => {
        expect(calls("tasks.columns")).toHaveLength(1);
        expect(calls("sync.changes")).toHaveLength(3);
      });
      await hint("later-task");
      expect((await cache.readCached(address))?.value?.columns).toEqual(columns);
      script["tasks.columns"] = () => ({ columns: next });
      releaseColumns({ columns });
      releaseChanges();
      await vi.waitFor(async () => expect((await cache.readCached(address))?.value?.columns).toEqual(next));
      await settle();
      expect(calls("tasks.columns")).toHaveLength(2);
      expect(calls("sync.changes").flatMap(([, { scope, cursor }]) =>
        scope.kind === "project_tasks" ? [cursor] : []).sort()).toEqual(["all-cursor", "all-cursor", "open-cursor", "open-cursor"]);
    } finally { releaseColumns({ columns }); releaseChanges(); }
  } finally { releases.forEach((release) => release()); vi.unstubAllGlobals(); }
});

it.each(["connection", "push"])("finishes a held scope wake after switching from whole-list to filtered ownership (%s)", async (entry) => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  configureScopedProject();
  const registry = await import("../src/core/scopedSyncRegistry.js");
  const runtime = await import("../src/core/scopedSyncRuntime.js");
  let releaseScope = registry.registerScopedSync({ deviceId: "dev-1", projectId: "p1", scope: registry.projectSyncScope("p1") });
  let releaseWake, enteredWake;
  const held = new Promise((resolve) => { releaseWake = resolve; });
  const wakeHeld = new Promise((resolve) => { enteredWake = resolve; });
  if (entry === "push") { sync.startCacheSync(); await passesSettled(sync, "dev-1"); }
  const method = entry === "push" ? "wakeScopedSyncChanges" : "captureScopedSync";
  const recover = runtime[method];
  const delayed = vi.spyOn(runtime, method).mockImplementation(async (...args) => {
    const result = recover(...args);
    enteredWake();
    await held;
    return result;
  });
  try {
    let pushed;
    if (entry === "connection") sync.startCacheSync();
    else pushed = registeredWatchers.find((watcher) => watcher.id === "s-inbox").onChanges([
      { entity_id: "p1", tasks: { task_ids: ["wake-before-switch"] } },
    ]);
    await wakeHeld;
    const connectionPass = entry === "connection" ? sync.passInFlight("dev-1") : sync.syncDevice("dev-1");
    expect(connectionPass).not.toBeNull();
    releaseScope();
    releaseScope = registry.registerScopedSync({ deviceId: "dev-1", projectId: "p1",
      scope: registry.projectSyncScope("p1", { state: "open" }), queryParams: { project_id: "p1", state: "open" } });
    const captured = runtime.captureScopedSync("dev-1");
    releaseWake();
    let finished = false;
    void Promise.all([pushed, connectionPass, captured]).then(() => { finished = true; });
    await vi.waitFor(() => expect(finished, "connection pass and captured recovery must drain after filter switch").toBe(true));
    const created = trackerTask({ id: "after-filter-switch", number: 8, state: "closed" });
    script["tasks.list"] = () => ({ tasks: [created] });
    await registeredWatchers.find((watcher) => watcher.id === "s-inbox").onChanges([
      { entity_id: "p1", tasks: { task_ids: [created.id] } },
    ]);
    await passesSettled(sync, "dev-1");
    await vi.waitFor(async () => expect((await read("p1", "tracker-tasks"))?.value?.tasks?.map((task) => task.id)).toContain(created.id));
  } finally { releaseWake(); releaseScope(); delayed.mockRestore(); vi.unstubAllGlobals(); }
});

it("publishes whole-list tasks across another tab's column refresh with independent runtimes and queues", async () => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  configureScopedProject();
  const trackerA = await import("../src/core/trackerCache.js");
  const old = trackerTask({ id: "before-other-tab", state: "closed" });
  const created = trackerTask({ id: "new-from-held-list", number: 9, state: "closed" });
  await cache.writeCached(trackerA.tasksAddress("dev-1", "p1"), {
    tasks: [old], read_order: 1, columns: [{ id: "backlog", name: "Old" }],
  });
  let releaseList, syncB, releaseScope;
  const heldList = new Promise((resolve) => { releaseList = resolve; });
  script["tasks.list"] = () => heldList;
  try {
    sync.startCacheSync();
    await called(bridge.call, () => calls("tasks.list").length > 0);
    // Independent module graphs model two tabs sharing only IndexedDB.
    vi.resetModules();
    syncB = await import("../src/core/cacheSync.js");
    const registryB = await import("../src/core/scopedSyncRegistry.js");
    const runtimeB = await import("../src/core/scopedSyncRuntime.js");
    const trackerB = await import("../src/core/trackerCache.js");
    const columns = [{ id: "backlog", name: "Renamed in tab B" }, { id: "new", name: "New" }];
    script["tasks.columns"] = () => ({ columns });
    // B has a mounted filtered query but no inbox project: only its scoped
    // metadata writer can touch A's whole-list support in this interleaving.
    script["project.list"] = () => ({ projects: [] });
    releaseScope = registryB.registerScopedSync({ deviceId: "dev-1", projectId: "p1",
      scope: registryB.projectSyncScope("p1", { state: "open" }), queryParams: { project_id: "p1", state: "open" } });
    // A frozen holder never grants B the lock. B becomes an eligible writer
    // through the same bounded timeout used in production.
    navigator.locks.request.mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    syncB.startCacheSync();
    await vi.advanceTimersByTimeAsync(syncB.LOCK_WAIT_MS);
    await runtimeB.captureScopedSync("dev-1");
    await vi.waitFor(async () => expect((await trackerB.readTasksRecord("dev-1", "p1"))?.columns).toEqual(columns));
    expect(calls("tasks.list")).toHaveLength(1);
    releaseList({ tasks: [old, created] });
    await Promise.all([passesSettled(sync, "dev-1"), passesSettled(syncB, "dev-1")]);
    const published = await trackerA.readTasksRecord("dev-1", "p1");
    expect(published.tasks.map((task) => task.id)).toContain(created.id);
    expect(published.columns).toEqual(columns);
    expect((await read("p1", "tracker-tasks"))?.value?.columns).toEqual(columns);
  } finally { releaseList({ tasks: [old, created] }); releaseScope?.(); syncB?.stopCacheSync(); vi.useRealTimers(); vi.unstubAllGlobals(); }
});

it("keeps the cold whole-project cache current when only the mounted open query is engine-owned", async () => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  configureScopedProject();
  const { mountTasksPane } = await import("../src/core/trackerTasksPane.js");
  const { projectColumnsAddress } = await import("../src/core/projectColumnsCache.js");
  const columns = [{ id: "backlog", name: "Backlog" }, { id: "closed", name: "Closed" }];
  script["tasks.columns"] = () => ({ columns });
  await cache.writeCached(projectColumnsAddress("dev-1", "p1"), { columns, columns_read_order: 1 });
  const registry = await import("../src/core/scopedSyncRegistry.js");
  const host = document.createElement("div");
  document.body.append(host);
  const { updateUiState, uiAddress } = await import("../src/core/localUiState.js");
  await updateUiState(uiAddress({ deviceId: "dev-1", entityId: "p1", view: "tasks:dev-1|p1", kind: "filters" }),
    () => ({ filters: { state: "open" } }));
  const pane = mountTasksPane(host, { projectId: "p1", projectName: "Project", deviceId: "dev-1", projectKey: "dev-1|p1",
    callRpc: (...args) => bridge.call(...args), feed: () => ({ workspaces: [], items: [] }),
    catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }), navigate: vi.fn() });
  try {
    expect((await read("p1", "tracker-tasks"))?.value).toBeUndefined();
    await vi.waitFor(() => expect(registry.trackedSyncScopes("dev-1").some(({ scope }) =>
      scope.kind === "project_tasks" && scope.filters.states?.includes("open"))).toBe(true));
    await boot([]);
    const created = trackerTask({ id: "new-closed-task", number: 7, state: "closed" });
    script["tasks.list"] = () => ({ tasks: [created] });
    await registeredWatchers.find((watcher) => watcher.id === "s-inbox").onChanges([
      { entity_id: "p1", tasks: { task_ids: [created.id] } },
    ]);
    await settle();
    expect((await read("p1", "tracker-tasks"))?.value?.tasks?.map((task) => task.id)).toContain(created.id);
    expect(calls("tasks.list").some(([, params]) => JSON.stringify(params) === JSON.stringify({ project_id: "p1" }))).toBe(true);
  } finally { pane.dispose(); host.remove(); vi.unstubAllGlobals(); }
});

it("runs durable engine requests and commits a cursor after a frozen Web Lock holder times out", async () => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn(async () => undefined) } });
  configureScopedProject([{ kind: "task", key: "fallback-task", revision: "1", row: {
    id: "fallback-task", project_id: "p1", number: 1, title: "Recovered after timeout", state: "open", watched: false,
    updated_at: "2026-11-03T12:00:00Z" } }]);
  const registry = await import("../src/core/scopedSyncRegistry.js");
  const scope = registry.projectSyncScope("p1");
  const release = registry.registerScopedSync({ deviceId: "dev-1", projectId: "p1", scope });
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    sync.startCacheSync();
    await settle();
    expect(calls("sync.snapshot")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(sync.LOCK_WAIT_MS);
    await settle();
    expect(calls("sync.snapshot").length).toBeGreaterThan(0);
    const { syncCursorAddress } = await import("../src/core/scopedTaskSyncCache.js");
    await vi.waitFor(async () => expect((await cache.readCached(syncCursorAddress("dev-1", scope, "p1")))?.value?.cursor).toBe("scoped-cursor"));
    expect((await read("p1", "tracker-tasks"))?.value?.tasks?.map((task) => task.id)).toContain("fallback-task");
    await vi.waitFor(() => expect(sync.passInFlight("dev-1")).toBeNull());
  } finally { release(); vi.useRealTimers(); vi.unstubAllGlobals(); }
});
it.each([false, true])("keeps refreshed scoped columns after a held legacy task walk finishes (paging=%s)", async (paging) => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  configureScopedProject();
  const pages = await import("../src/core/trackerPages.js");
  const paged = vi.spyOn(pages, "pagesTasks").mockReturnValue(paging);
  const registry = await import("../src/core/scopedSyncRegistry.js");
  const runtime = await import("../src/core/scopedSyncRuntime.js");
  const task = trackerTask({ id: "held-closed-task", state: "closed" });
  const created = trackerTask({ id: "created-during-legacy-read", number: 2, state: "closed" });
  const columns = [{ id: "custom", name: "New column" }, { id: "backlog", name: "Renamed" }];
  await cache.writeCached({ deviceId: "dev-1", entityId: "p1", kind: "tracker-tasks" }, {
    tasks: [task], read_order: 1, columns: [{ id: "backlog", name: "Old name" }],
  });
  let releaseList, releaseScope;
  const legacy = new Promise((resolve) => { releaseList = resolve; });
  script["tasks.list"] = () => legacy;
  script["tasks.columns"] = () => ({ columns });
  try {
    sync.startCacheSync();
    await vi.waitFor(() => expect(calls("tasks.list").length).toBeGreaterThan(0));
    releaseScope = registry.registerScopedSync({ deviceId: "dev-1", projectId: "p1",
      scope: registry.projectSyncScope("p1", { state: "open" }), queryParams: { project_id: "p1", state: "open" } });
    const recovery = runtime.captureScopedSync("dev-1");
    await settle();
    await vi.waitFor(() => expect(calls("tasks.columns").length).toBeGreaterThan(0));
    releaseList({ tasks: [task, created] });
    await Promise.all([recovery, passesSettled(sync, "dev-1")]);
    expect((await read("p1", "tracker-tasks"))?.value?.tasks?.map((task) => task.id)).toContain(created.id);
    expect((await read("p1", "tracker-tasks"))?.value?.columns).toEqual(columns);
  } finally { releaseList({ tasks: [task, created] }); releaseScope?.(); paged.mockRestore(); vi.unstubAllGlobals(); }
});


it("uses columns-only support for a cold pushed task read without refetching metadata", async () => {
  script["project.list"] = () => ({ projects: [] });
  await boot([]);
  const tracker = await import("../src/core/trackerCache.js");
  const { projectColumnsAddress } = await import("../src/core/projectColumnsCache.js");
  const columns = [{ id: "custom", name: "Cached metadata" }];
  await cache.writeCached(projectColumnsAddress("dev-1", "p1"), { columns, columns_read_order: 1 });
  expect(await tracker.readTasksRecord("dev-1", "p1")).toBeNull();
  const created = trackerTask({ id: "cold-project-task", number: 1 });
  script["tasks.list"] = () => ({ tasks: [created] });
  bridge.call.mockClear();
  await registeredWatchers.find((watcher) => watcher.id === "s-inbox").onChanges([
    { entity_id: "p1", tasks: { task_ids: [created.id] } },
  ]);
  expect(calls("tasks.columns")).toHaveLength(0);
  expect((await tracker.readTasksRecord("dev-1", "p1"))?.columns).toEqual(columns);
  expect((await tracker.readTasksRecord("dev-1", "p1"))?.tasks.map((task) => task.id)).toEqual([created.id]);
});


const projectDeviceRecords = () => [deviceRecords().find((record) => record.kind === "project"), ...projectOwnerRecords()];
const expectedDeviceWorker = {
  id: "worker", owner_id: "project-owner", project_id: "proj-1", workspace_id: null,
  conversation_id: "worker", thread_id: "thread-worker", thread_generation_revision: "1", ordinal: 1,
  provider: "codex", model: "synthetic-model", effort: "medium", watched: true, choice_revision: 1,
  created_at: "2026-11-01T12:00:00Z", title: "Worker", topic: "Worker", name: "Worker", created_by: null,
  read_through_sequence: "0", watch_started_after: "0", last_sequence: "5", unread_count: 2, unread_reason: "reply", project_role: "worker",
};
const expectedDeviceProjectRoster = { entity_id: "project-owner", pinned_agent_id: "coordinator", agents: [
  expectedDeviceWorker,
  { ...expectedDeviceWorker, id: "coordinator", conversation_id: "coordinator", thread_id: "thread-coordinator", ordinal: 3,
    title: "Coordinator", topic: "Coordinator", name: "Coordinator", project_role: "coordinator" },
] };


it.each([
  ["3.34.0", false, false], ["3.33.0", true, false], ["3.34.0", true, true],
])("selects exactly one device list and roster writer (wire %s, sync.device=%s)", async (version, capable, owned) => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  deviceScopedSupported = capable; deviceWireVersion = version;
  projectWorkersSupported = true;
  const records = projectDeviceRecords();
  const listedProject = { ...records[0].row, entity_id: "project-owner", run_id: "project-owner" };
  script["sync.snapshot"] = () => scopedAnswer({ watermark: "1", cursor: "device-cursor", records });
  script["sync.changes"] = () => scopedAnswer({ head: "1", cursor: "device-cursor", changes: [] });
  script["project.list"] = () => ({ projects: [listedProject] });
  const roster = { entity_id: "project-owner", pinned_agent_id: "coordinator", agents: [
    { id: "worker", ordinal: 1, project_role: "worker" },
    { id: "coordinator", ordinal: 3, project_role: "coordinator" },
  ] };
  script["agent.list"] = () => roster;
  await cache.writeCached({ deviceId: "dev-1", entityId: "", kind: "projects" }, [listedProject]);
  await cache.writeCached({ deviceId: "dev-1", entityId: "", kind: "workspaces" }, []);
  await cache.writeCached({ deviceId: "dev-1", entityId: "", kind: "feed" }, { items: [], projects: [listedProject], workspaces: [] });
  await cache.writeCached({ deviceId: "dev-1", entityId: "project-owner", kind: "project-agents" }, roster);
  try {
    sync.startCacheSync();
    await passesSettled(sync, "dev-1");
    expect(calls("sync.snapshot").filter(([, params]) => params.scope.kind === "device").length > 0).toBe(owned);
    for (const method of ["project.list", "workspace.list"]) {
      expect(calls(method).length > 0, method).toBe(!owned);
    }
    expect(calls("agent.list").length).toBeGreaterThan(0);
    expect(calls("board.list").length).toBeGreaterThan(0);
    const published = (await read("project-owner", "project-agents")).value;
    expect(published).toEqual(owned ? expectedDeviceProjectRoster : roster);
  } finally { vi.unstubAllGlobals(); }
});


it.each([false, true])("switches device and legacy list ownership on reconnect (initial sync.device=%s)", async (initial) => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  deviceScopedSupported = initial;
  script["sync.snapshot"] = () => scopedAnswer({ watermark: "1", cursor: "device-cursor", records: [] });
  script["sync.changes"] = () => scopedAnswer({ head: "1", cursor: "device-cursor", changes: [] });
  try {
    sync.startCacheSync();
    await passesSettled(sync, "dev-1");
    expect(calls("board.list").length > 0).toBe(true);
    bridge.call.mockClear();
    deviceScopedSupported = !initial;
    registerDevice("dev-1");
    for (const changed of stateListeners) changed();
    await passesSettled(sync, "dev-1");
    for (const method of ["project.list", "workspace.list"]) {
      expect(calls(method).length > 0, method).toBe(initial);
    }
    expect(calls("board.list").length).toBeGreaterThan(0);
    expect(calls("sync.snapshot").filter(([, params]) => params.scope.kind === "device").length > 0).toBe(!initial);
  } finally { vi.unstubAllGlobals(); }
});

it("wakes the device engine for legacy state pushes while preserving its cached row and ownership", async () => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  deviceScopedSupported = true;
  script["sync.snapshot"] = () => scopedAnswer({ watermark: "1", cursor: "device-cursor", records: [] });
  script["sync.changes"] = () => scopedAnswer({ head: "1", cursor: "device-cursor", changes: [] });
  const row = branchItem({ title: "Cached engine row", agents: [] });
  await cache.writeCached({ deviceId: "dev-1", entityId: "run-1", kind: "row" }, row);
  await cache.writeCached({ deviceId: "dev-1", entityId: "", kind: "projects" }, []);
  await cache.writeCached({ deviceId: "dev-1", entityId: "", kind: "workspaces" }, []);
  await cache.writeCached({ deviceId: "dev-1", entityId: "", kind: "feed" }, { items: [row], projects: [], workspaces: [] });
  try {
    sync.startCacheSync(); await passesSettled(sync, "dev-1");
    const before = await read("run-1", "row");
    bridge.call.mockClear();
    await registeredWatchers.find((watcher) => watcher.id === "s-inbox").onChanges([
      { entity_id: "run-1", state: { ...row, title: "Stale legacy row" } },
      { entity_id: "board", state: { projects: [{ project_id: "legacy-only" }], removed: ["run-1"] } },
    ]);
    await settle();
    expect(await read("run-1", "row")).toEqual(before);
    expect((await read("", "projects")).value).toEqual([]);
    expect(calls("sync.changes").some(([, params]) => params.scope.kind === "device")).toBe(true);
  } finally { vi.unstubAllGlobals(); }
});


it("enriches only existing engine rows with runtime state without replacing durable names, reads or membership", async () => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  deviceScopedSupported = true; projectWorkersSupported = true;
  const records = projectDeviceRecords().map((record) => record.kind === "agent"
    ? { ...record, row: { ...record.row, read_through_sequence: "9", last_sequence: "9", unread_count: 0 } } : record);
  script["sync.snapshot"] = () => scopedAnswer({ watermark: "1", cursor: "device-cursor", records });
  script["sync.changes"] = () => scopedAnswer({ head: "1", cursor: "device-cursor", changes: [] });
  try {
    sync.startCacheSync(); await passesSettled(sync, "dev-1");
    const row = (await read("project-owner", "row")).value;
    const roster = (await read("project-owner", "project-agents")).value;
    expect(row).toBeDefined(); expect(roster).toBeDefined();
    const state = { ...row, title: "Legacy title", working: true, stat: { files_changed: 3, insertions: 8, deletions: 1 }, agents: row.agents.map((agent) => ({ ...agent,
      name: "Legacy agent", topic: "Legacy topic", read_through_sequence: "1", unread_count: 8, working: true,
    })).concat({ id: "legacy-only", working: true }) };
    await registeredWatchers.find((watcher) => watcher.id === "s-inbox").onChanges([
      { entity_id: "project-owner", state }, { entity_id: "legacy-new-owner", state: { ...state, entity_id: "legacy-new-owner" } },
    ]);
    await settle();
    const written = (await read("project-owner", "row")).value;
    expect(written).toEqual({ ...row, working: true, stat: state.stat, agents: row.agents.map((agent) => ({ ...agent, working: true })) });
    expect(await read("legacy-new-owner", "row")).toBeUndefined();
    expect((await read("", "feed")).value.items).toMatchObject([written]);
    const observed = new Set(row.agents.map((agent) => agent.id));
    expect((await read("project-owner", "project-agents")).value).toEqual({ ...roster, working: true, stat: state.stat,
      agents: roster.agents.map((agent) => observed.has(agent.id) ? { ...agent, working: true } : agent) });
  } finally { vi.unstubAllGlobals(); }
});


it.each(["3.33.0", "3.34.0"])("restores the whole legacy pass when reconnect crosses wire compatibility from %s", async (version) => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  deviceScopedSupported = true; deviceWireVersion = version; projectWorkersSupported = true;
  script["sync.snapshot"] = () => scopedAnswer({ watermark: "1", cursor: "device-cursor", records: [] });
  script["sync.changes"] = () => scopedAnswer({ head: "1", cursor: "device-cursor", changes: [] });
  script["project.list"] = () => ({ projects: [projectList] });
  await cache.writeCached({ deviceId: "dev-1", entityId: "", kind: "projects" }, [projectList]);
  await cache.writeCached({ deviceId: "dev-1", entityId: "", kind: "workspaces" }, []);
  await cache.writeCached({ deviceId: "dev-1", entityId: "", kind: "feed" }, { items: [], projects: [projectList], workspaces: [] });
  try {
    sync.startCacheSync(); await passesSettled(sync, "dev-1");
    bridge.call.mockClear();
    deviceWireVersion = version === "3.34.0" ? "3.33.0" : "3.34.0";
    registerDevice("dev-1"); for (const changed of stateListeners) changed();
    await passesSettled(sync, "dev-1");
    for (const method of ["project.list", "workspace.list", "agent.list"]) {
      expect(calls(method).length > 0, method).toBe(version === "3.34.0");
    }
    expect(calls("board.list").length).toBeGreaterThan(0);
    expect(calls("sync.snapshot").filter(([, params]) => params.scope.kind === "device").length > 0).toBe(version === "3.33.0");
  } finally { vi.unstubAllGlobals(); }
});


it("enriches cached workspace liveness without overwriting engine lifecycle facts or directory ownership", async () => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  deviceScopedSupported = true;
  const records = deviceRecords().filter((record) => ["project", "workspace", "workspace_lifecycle", "owner_session", "project_session"].includes(record.kind));
  script["sync.snapshot"] = () => scopedAnswer({ watermark: "1", cursor: "device-cursor", records });
  script["sync.changes"] = () => scopedAnswer({ head: "1", cursor: "device-cursor", changes: [] });
  try {
    sync.startCacheSync(); await passesSettled(sync, "dev-1");
    const workspace = (await read("", "workspaces")).value.find((row) => row.id === "workspace-1");
    expect(workspace).toBeDefined();
    await registeredWatchers.find((watcher) => watcher.id === "s-inbox").onChanges([{ entity_id: "board", state: { workspaces: [
      { ...workspace, name: "Legacy workspace", lifecycle: { size_bytes: 999, pruned_bytes: 999, idle: true, reclaimable: true, holds: ["dirty"], dirty_files: 3 } },
      { id: "legacy-only-workspace", name: "Legacy only" },
    ] } }]);
    await settle();
    const expected = [{ ...workspace, lifecycle: { ...workspace.lifecycle, idle: true, reclaimable: true, holds: ["dirty"], dirty_files: 3 } }];
    expect((await read("", "workspaces")).value).toEqual(expected);
    expect((await read("", "feed")).value.workspaces).toEqual(expected);
  } finally { vi.unstubAllGlobals(); }
});


it.each([
  ["3.34.0", true], ["3.33.0", true], ["3.34.0", false],
])("thread session tips yield both their writes and push marks to the device scope (wire %s, advertised %s)", async (version, advertised) => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  deviceScopedSupported = advertised; deviceWireVersion = version;
  const owned = advertised && version === "3.34.0";
  const initial = deviceRecords().filter((record) => ["project", "workspace", "owner_session", "project_session"].includes(record.kind));
  const project = initial.find((record) => record.kind === "project").row;
  const workspace = initial.find((record) => record.kind === "workspace").row;
  const owner = initial.find((record) => record.kind === "owner_session").row;
  const projectSession = initial.find((record) => record.kind === "project_session").row;
  script["project.list"] = () => ({ projects: [{ ...project, ...projectSession }] });
  script["workspace.list"] = () => ({ workspaces: [{ ...workspace, entity_id: owner.owner_id,
    session_started_ms: owner.session_started_ms, last_activity_ms: owner.last_activity_ms }] });
  script["sync.snapshot"] = () => scopedAnswer({ watermark: "1", cursor: "device-tip-cursor", records: initial });
  script["sync.changes"] = () => scopedAnswer({ head: "1", cursor: "device-tip-cursor", changes: [] });
  sync.startCacheSync(); await passesSettled(sync, "dev-1");
  await cache.writeCached({ deviceId: "dev-1", entityId: "owner-1", kind: "thread", sub: "agent-1" }, {
    thread_id: "thread-1", thread_generation_revision: 1, deliveredSequence: 1, items: [], total: 1,
  });
  const before = { projects: await read("", "projects"), workspaces: await read("", "workspaces") };
  let entered, release;
  const requested = new Promise((resolve) => { entered = resolve; });
  const response = new Promise((resolve) => { release = resolve; });
  const nextSession = { session_started_ms: owner.session_started_ms + 1_500, last_activity_ms: owner.last_activity_ms + 2_000 };
  const changes = initial.filter((record) => record.kind !== "workspace").map((record, index) => ({
    ...record, revision: String(index + 2), seq: String(index + 2), operation: "upsert",
    row: record.kind === "project" ? { ...record.row, name: "Device publication from the same push" } : { ...record.row, ...nextSession },
  }));
  const catchup = scopedAnswer({ head: "4", cursor: "device-tip-next", changes });
  if (owned) script["sync.changes"] = () => { entered(); return response; };
  const generations = await import("../src/core/conversationReset.js");
  const reconcile = generations.reconcileConversationGeneration;
  const generation = vi.spyOn(generations, "reconcileConversationGeneration").mockImplementation(async (options) => {
    // Reproduce the production ordering deterministically: the engine has
    // captured its fence and sent sync.changes before this push's tip lands.
    if (owned && options.entityId === "owner-1") await requested;
    return reconcile(options);
  });
  const fences = await import("../src/core/pushFence.js");
  const marks = vi.spyOn(fences, "notePush");
  const tipSession = { session_started_ms: owner.session_started_ms, last_activity_ms: owner.last_activity_ms + 1_000 };
  const tip = { agent_id: "agent-1", conversation_id: "agent-1", thread_id: "thread-1", thread_generation_revision: 1,
    project_id: "proj-1", workspace_id: "workspace-1", project_session: tipSession, workspace_session: tipSession,
    since_sequence: 1, last_sequence: 2, items: [{ type: "message",
      data: { id: "tip-message", sequence: 2, role: "agent", body: "Synthetic message", created_at: "2026-11-01T12:00:01Z" } }] };
  bridge.call.mockClear();
  try {
    const pushed = registeredWatchers.find((watcher) => watcher.id === "s-inbox").onChanges([
      { entity_id: "owner-1", thread: [tip] },
    ]);
    if (owned) await requested;
    await pushed;
    expect((await read("owner-1", "thread", "agent-1")).value).toMatchObject({
      thread_id: "thread-1", thread_generation_revision: 1, deliveredSequence: 2,
    });
    const rootMarks = marks.mock.calls.filter(([address]) => address.entityId === "" && ["projects", "workspaces"].includes(address.kind));
    if (owned) {
      expect(rootMarks).toEqual([]);
      expect(await read("", "projects")).toEqual(before.projects);
      expect(await read("", "workspaces")).toEqual(before.workspaces);
      release(catchup);
      await vi.waitFor(async () => {
        const projects = (await read("", "projects")).value;
        const workspaces = (await read("", "workspaces")).value;
        expect(projects.find((row) => row.id === "proj-1")).toMatchObject({ name: "Device publication from the same push", ...nextSession });
        expect(workspaces.find((row) => row.id === "workspace-1")).toMatchObject(nextSession);
      }, { timeout: 5_000 });
      expect(calls("sync.changes")).toHaveLength(1);
      expect(calls("sync.head")).toHaveLength(0);
    } else {
      expect(rootMarks.map(([address]) => address.kind).sort()).toEqual(["projects", "workspaces"]);
      expect((await read("", "projects")).value.find((row) => row.id === "proj-1")).toMatchObject(tipSession);
      expect((await read("", "workspaces")).value.find((row) => row.id === "workspace-1")).toMatchObject(tipSession);
      expect(calls("sync.changes")).toHaveLength(0);
    }
  } finally { release(catchup); generation.mockRestore(); marks.mockRestore(); vi.unstubAllGlobals(); }
});


const runtimeBoardObservation = (label) => ({
  pending: [{ entity_id: "pending-worktree", project_id: "proj-1", project: "Synthetic project", title: label,
    branch: "creating-branch", state: "creating", checkout_id: "pending-worktree", implements: null, isolation: "worktree", pending_seconds: 3 }],
  external_worktrees: [{ worktree_id: "external-worktree", project_id: "proj-1", path: "/synthetic/external", branch: "outside",
    base_branch: "dev", isolation: "worktree", adoptable: true, agent_working: false, can_finish: false }],
  plans: [{ plan_id: "legacy-plan", project_id: "proj-1", goal: label, state: "drafting", needs_attention: false }],
  runs: [{ run_id: "legacy-run", project_id: "proj-1", goal: label, state: "review", base_branch: "dev", base_sha: "synthetic-base-sha" }],
});
const stampedRuntimeRows = (rows) => rows.map((row) => ({ ...row, deviceId: "dev-1", projectKey: "dev-1/proj-1" }));
const expectRuntimeBoard = (feed, observation) => {
  expect(feed.pending).toEqual(stampedRuntimeRows(observation.pending));
  expect(feed.externalWorktrees).toEqual(stampedRuntimeRows(observation.external_worktrees));
  expect(feed.plans).toEqual(stampedRuntimeRows(observation.plans));
  expect(feed.runs).toEqual(stampedRuntimeRows(observation.runs));
};

describe("scoped roster recovery overlaps the board", () => {
  const [worker, pin] = expectedDeviceProjectRoster.agents;
  const owner = expectedDeviceProjectRoster.entity_id;
  const roster = async () => (await read(owner, "project-agents")).value;
  const boardReply = { items: [{ kind: "project", entity_id: owner, agents: [{ ...pin, working: false }] }] };
  let boardRead;

  beforeEach(() => {
    vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
    deviceScopedSupported = projectWorkersSupported = scopedSupported = true;
    script["sync.snapshot"] = () => scopedAnswer({ watermark: "1", cursor: "device-cursor", records: projectDeviceRecords() });
    script["sync.changes"] = () => scopedAnswer({ head: "1", cursor: "device-cursor", changes: [] });
    contexts.get("dev-1").adapter = {};
    boardRead = Promise.withResolvers();
    script["board.list"] = () => boardRead.promise;
    script["agent.list"] = () => ({ ...expectedDeviceProjectRoster, agents: [
      { ...worker, working: true }, { ...pin, working: true },
    ] });
    sync.startCacheSync();
  });

  afterEach(async () => {
    boardRead.resolve(null);
    await passesSettled(sync, "dev-1");
    vi.unstubAllGlobals();
  });

  it("keeps early replies private until board publication, then applies the complete digest once", async () => {
    await vi.waitFor(() => expect(calls("agent.list")).toHaveLength(1));
    expect(calls("board.list")).toHaveLength(1);
    expect(calls("agent.list")[0][2]).toMatchObject({ priority: "background" });
    expect((await roster()).agents[0].working).toBeUndefined();
    boardRead.resolve(boardReply);
    await passesSettled(sync, "dev-1");
    expect((await roster()).agents.map((agent) => agent.working)).toEqual([true, true]);
    expect(calls("agent.list")).toHaveLength(1);
  });

  it("lets a new pane publish before an in-flight board and roster take the cache", async () => {
    const { trackVisibleRead } = await import("../src/core/visibleReadPriority.js");
    await vi.waitFor(() => expect(calls("agent.list")).toHaveLength(1));
    const visible = Promise.withResolvers();
    trackVisibleRead(contexts.get("dev-1").adapter, visible.promise);
    try {
      boardRead.resolve(boardReply);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect((await roster()).agents[0].working).toBeUndefined();
    } finally { visible.resolve(); }
    await passesSettled(sync, "dev-1");
    expect((await roster()).agents[0].working).toBe(true);
  });

  it.each(["board refusal", "session replacement", "owner removal"])("drops the early roster after %s", async (reason) => {
    await vi.waitFor(() => expect(calls("agent.list")).toHaveLength(1));
    if (reason === "session replacement") registerDevice("dev-1");
    if (reason === "owner removal") await cache.writeCached({ deviceId: "dev-1", entityId: "", kind: "projects" }, []);
    boardRead.resolve(reason === "board refusal" ? null : boardReply);
    await passesSettled(sync, "dev-1");
    expect((await roster()).agents[0].working).toBeUndefined();
  });

  it("rechecks worker membership after the board before retiring absent workers", async () => {
    await vi.waitFor(() => expect(calls("agent.list")).toHaveLength(1));
    const extra = { ...worker, id: "new-worker", thread_id: "new-thread", working: true };
    const updated = { ...expectedDeviceProjectRoster, agents: [worker, pin, extra] };
    await cache.writeCached({ deviceId: "dev-1", entityId: owner, kind: "project-agents" }, updated);
    script["agent.list"] = () => updated;
    boardRead.resolve(boardReply);
    await passesSettled(sync, "dev-1");
    expect(calls("agent.list")).toHaveLength(2);
    expect((await roster()).agents[2]).toMatchObject({ id: extra.id, working: true });
  });

  it("keeps a newer complete roster repaired by a thread-only push", async () => {
    await vi.waitFor(() => expect(calls("agent.list")).toHaveLength(1));
    script["agent.list"] = () => ({ ...expectedDeviceProjectRoster, agents: [
      { ...worker, working: false }, { ...pin, working: true },
    ] });
    const inbox = registeredWatchers.find((watcher) => watcher.id === "s-inbox");
    await inbox.onChanges([{ entity_id: owner, thread: [
      { agent_id: worker.id, conversation_id: worker.conversation_id, last_sequence: 0 },
    ] }]);
    expect((await roster()).agents[0].working).toBe(false);
    boardRead.resolve(boardReply);
    await passesSettled(sync, "dev-1");
    expect((await roster()).agents.map((agent) => agent.working)).toEqual([false, true]);
  });

  it("keeps a newer pushed observation while the board is outstanding", async () => {
    await vi.waitFor(() => expect(calls("agent.list")).toHaveLength(1));
    const { enrichDeviceRuntimeState } = await import("../src/core/scopedDeviceRuntime.js");
    await enrichDeviceRuntimeState("dev-1", owner, { agents: [{ ...worker, working: false }] },
      () => true, { pushed: true });
    boardRead.resolve(boardReply);
    await passesSettled(sync, "dev-1");
    expect((await roster()).agents[0].working).toBe(false);
  });
});

it("hydrates scoped inbox dates for a watched idle project worker missing from the board", async () => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  deviceScopedSupported = true; projectWorkersSupported = true; inboxDatesSupported = true;
  script["sync.snapshot"] = () => scopedAnswer({ watermark: "1", cursor: "device-cursor", records: projectDeviceRecords() });
  script["sync.changes"] = () => scopedAnswer({ head: "1", cursor: "device-cursor", changes: [] });
  const pin = expectedDeviceProjectRoster.agents[1];
  script["board.list"] = () => ({ items: [{ kind: "project", entity_id: "project-owner", agents: [pin] }] });
  const date = "2026-12-14T16:30:00Z";
  script["agent.list"] = () => ({ ...expectedDeviceProjectRoster, agents: [
    { ...expectedDeviceWorker, state: "idle", working: false, last_message_at: date, ended_at: date }, pin,
  ] });
  try {
    sync.startCacheSync(); await passesSettled(sync, "dev-1");
    expect((await read("project-owner", "project-agents")).value.agents[0])
      .toMatchObject({ id: "worker", last_message_at: date, ended_at: date });
  } finally { vi.unstubAllGlobals(); }
});

it("refreshes a cached working project worker through the full roster on reconnect", async () => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  deviceScopedSupported = true; projectWorkersSupported = true;
  script["sync.snapshot"] = () => scopedAnswer({ watermark: "1", cursor: "device-cursor", records: projectDeviceRecords() });
  script["sync.changes"] = () => scopedAnswer({ head: "1", cursor: "device-cursor", changes: [] });
  script["board.list"] = () => ({ items: [{ kind: "project", entity_id: "project-owner",
    agents: [expectedDeviceProjectRoster.agents[1]] }] });
  script["agent.list"] = () => ({ ...expectedDeviceProjectRoster, agents: [
    { ...expectedDeviceWorker, state: "idle", working: false, working_time: null }, expectedDeviceProjectRoster.agents[1],
  ] });
  try {
    sync.startCacheSync(); await passesSettled(sync, "dev-1");
    const { enrichDeviceRuntimeState } = await import("../src/core/scopedDeviceRuntime.js");
    await enrichDeviceRuntimeState("dev-1", "project-owner", { agents: [
      { ...expectedDeviceWorker, state: "live", working: true, working_time: { since: "2026-11-08T16:41:11Z" } },
    ] }, () => true);
    await sync.syncDevice("dev-1", "connection");
    await passesSettled(sync, "dev-1");
    expect((await read("project-owner", "project-agents")).value.agents[0])
      .toMatchObject({ state: "idle", working: false, working_time: null });
  } finally { vi.unstubAllGlobals(); }
});

it("tracks a project worker's running and completed subagent through pin-only state pushes", async () => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  deviceScopedSupported = true; projectWorkersSupported = true;
  projectWorkerSurfacesSupported = true;
  script["sync.snapshot"] = () => scopedAnswer({ watermark: "1", cursor: "device-cursor", records: projectDeviceRecords() });
  script["sync.changes"] = () => scopedAnswer({ head: "1", cursor: "device-cursor", changes: [] });
  const [worker, coordinator] = expectedDeviceProjectRoster.agents;
  const pin = { ...coordinator, state: "live", working: false };
  const stopped = { ...worker, state: "live", working: false };
  const child = { id: "native-child", label: "explore", state: "running", started_at: 2000 };
  const state = { kind: "branch", run_id: "project-owner", agents: [pin] };
  script["board.list"] = () => ({ items: [state] });
  let observation = stopped;
  script["agent.list"] = (params) => {
    const { surfaces, ...compact } = observation;
    const digest = params.include_surfaces && surfaces ? observation : compact;
    return { ...expectedDeviceProjectRoster, agents: [digest, pin] };
  };
  const readWorker = async () => (await read("project-owner", "project-agents")).value.agents[0];
  try {
    sync.startCacheSync(); await passesSettled(sync, "dev-1");
    expect((await readWorker()).working).not.toBe(true);
    bridge.call.mockClear();

    const inbox = registeredWatchers.find((watcher) => watcher.id === "s-inbox");
    const publish = () => inbox.onChanges([{ entity_id: "project-owner", state }]);
    observation = { ...stopped, working: true, turn_open: false, working_time: { since: "2026-11-08T16:41:11Z" },
      surfaces: { subagents: [child] } };
    await publish();
    expect(await readWorker()).toMatchObject({ working: true, turn_open: false, working_time: observation.working_time,
      surfaces: observation.surfaces });
    observation = { ...stopped, surfaces: { subagents: [{ ...child, state: "done", duration_ms: 5000 }] } };
    await publish();
    expect(await readWorker()).toMatchObject({ working: false, working_time: null, surfaces: observation.surfaces });
    expect(calls("agent.list")).toHaveLength(2);
    expect(calls("thread.page")).toHaveLength(0);
  } finally { vi.unstubAllGlobals(); }
});

it("keeps the scoped project roster working across a strict bridge downgrade", async () => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  script["sync.snapshot"] = () => scopedAnswer({ watermark: "1", cursor: "device-cursor", records: projectDeviceRecords() });
  script["sync.changes"] = () => scopedAnswer({ head: "1", cursor: "device-cursor", changes: [] });
  const [worker, coordinator] = expectedDeviceProjectRoster.agents;
  const pin = { ...coordinator, state: "live", working: false };
  const since = 2000;
  const child = { id: "native-child", label: "explore", state: "running", started_at: since };
  const idle = { ...worker, state: "live", working: false, turn_open: false,
    surface_session_generation: "session-worker", surface_activity: { agents_running: 0, since: null, background_running: false } };
  const running = { ...idle, working: true, working_time: { since: "2026-11-08T16:41:11Z" },
    surface_activity: { agents_running: 1, since, background_running: false }, surfaces: { subagents: [child] } };
  const state = { kind: "branch", run_id: "project-owner", agents: [pin] };
  script["board.list"] = () => ({ items: [state] });
  let greeting;
  const setGreeting = (next) => {
    greeting = next;
    expect(greeting.capabilities).toEqual(expect.arrayContaining(["agents.projectWorkers", "params.strict", "sync.device"]));
    const parsed = capabilitiesOf(greeting);
    deviceWireVersion = greeting.api_version;
    deviceScopedSupported = parsed.sync.device;
    projectWorkersSupported = parsed.agents.projectWorkers;
    projectWorkerSurfacesSupported = parsed.agents.projectWorkerSurfaces;
  };
  script["agent.list"] = (params) => {
    const detail = greeting.capabilities.includes("agents.projectWorkerSurfaces");
    if (!detail && Object.hasOwn(params, "include_surfaces")) throw new Error("strict bridge: unknown parameter include_surfaces");
    return { ...expectedDeviceProjectRoster, agents: [detail && params.include_surfaces ? running : idle, pin] };
  };
  const readWorker = async () => (await read("project-owner", "project-agents")).value.agents.find((agent) => agent.id === worker.id);
  const compactRead = { entity_id: "project-owner", include_project_workers: true };
  const expectRosterReads = (detail) => {
    const asks = paramsOf("agent.list");
    expect(asks.length).toBeGreaterThan(0);
    for (const params of asks) {
      expect(Object.hasOwn(params, "include_surfaces")).toBe(detail);
      expect(params).toEqual(detail ? { ...compactRead, include_surfaces: true } : compactRead);
    }
  };
  const reconnect = async (next) => {
    bridge.call.mockClear();
    setGreeting(next);
    registerDevice("dev-1");
    for (const changed of stateListeners) changed();
    await passesSettled(sync, "dev-1");
  };
  try {
    setGreeting(strictWorkerRosterGreeting);
    sync.startCacheSync(); await passesSettled(sync, "dev-1");
    expectRosterReads(false);
    expect(await readWorker()).toMatchObject(idle);

    await reconnect(detailedWorkerRosterGreeting);
    expectRosterReads(true);
    expect(await readWorker()).toMatchObject(running);

    await reconnect(strictWorkerRosterGreeting);
    expectRosterReads(false);
    const held = await readWorker();
    expect(held).toMatchObject({ ...idle, working_time: null });
    expect(held.surfaces?.subagents || []).not.toContainEqual(expect.objectContaining({ state: "running" }));
  } finally { vi.unstubAllGlobals(); }
});

it.each(["connection", "reconnect", "visibility"])("refreshes runtime observations without replacing device ownership on %s", async (trigger) => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  deviceScopedSupported = true; projectWorkersSupported = true;
  const records = projectDeviceRecords();
  script["sync.snapshot"] = () => scopedAnswer({ watermark: "1", cursor: "device-cursor", records });
  script["sync.changes"] = () => scopedAnswer({ head: "1", cursor: "device-cursor", changes: [] });
  let observation = runtimeBoardObservation("First runtime observation");
  script["board.list"] = () => ({ ...observation, items: [{ kind: "capture", capture_id: "legacy-only" }],
    projects: [{ project_id: "legacy-project" }], workspaces: [{ id: "legacy-workspace" }] });
  try {
    sync.startCacheSync(); await passesSettled(sync, "dev-1");
    expect(calls("board.list")).toHaveLength(1);
    expectRuntimeBoard((await read("", "feed")).value, observation);
    const owned = { projects: await read("", "projects"), workspaces: await read("", "workspaces"),
      row: await read("project-owner", "row"), roster: await read("project-owner", "project-agents") };
    bridge.call.mockClear();
    observation = runtimeBoardObservation("Next runtime observation");
    if (trigger === "connection") await sync.syncDevice("dev-1", "connection");
    if (trigger === "reconnect") { registerDevice("dev-1"); for (const changed of stateListeners) changed(); }
    if (trigger === "visibility") document.dispatchEvent(new Event("visibilitychange"));
    await passesSettled(sync, "dev-1");
    expect(calls("board.list")).toHaveLength(1);
    expectRuntimeBoard((await read("", "feed")).value, observation);
    expect((await read("", "projects")).value).toEqual(owned.projects.value);
    expect((await read("", "workspaces")).value).toEqual(owned.workspaces.value);
    expect((await read("project-owner", "row")).value).toEqual(owned.row.value);
    expect((await read("project-owner", "project-agents")).value).toEqual(owned.roster.value);
    expect((await read("", "feed")).value.items.some((row) => row.capture_id === "legacy-only")).toBe(false);
    for (const method of ["project.list", "workspace.list"]) expect(calls(method), method).toHaveLength(0);
    expect(calls("agent.list").map(([, params]) => params)).toEqual([
      { entity_id: "project-owner", include_project_workers: true },
    ]);
  } finally { vi.unstubAllGlobals(); }
});

it("owned board pushes replace only present runtime collections and explicit empties clear them", async () => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  deviceScopedSupported = true;
  script["sync.snapshot"] = () => scopedAnswer({ watermark: "1", cursor: "device-cursor", records: projectDeviceRecords() });
  script["sync.changes"] = () => scopedAnswer({ head: "1", cursor: "device-cursor", changes: [] });
  try {
    sync.startCacheSync(); await passesSettled(sync, "dev-1");
    const before = { projects: await read("", "projects"), workspaces: await read("", "workspaces"),
      row: await read("project-owner", "row"), roster: await read("project-owner", "project-agents") };
    const observation = runtimeBoardObservation("Pushed runtime observation");
    const inbox = registeredWatchers.find((watcher) => watcher.id === "s-inbox");
    await inbox.onChanges([{ entity_id: "board", state: { ...observation, items: [], projects: [], workspaces: [] } }]);
    await settle();
    expectRuntimeBoard((await read("", "feed")).value, observation);
    await inbox.onChanges([{ entity_id: "board", state: { pending: [] } }]); await settle();
    const partial = (await read("", "feed")).value;
    expectRuntimeBoard(partial, { ...observation, pending: [] });
    await inbox.onChanges([{ entity_id: "board", state: { plans: [], runs: [], external_worktrees: [] } }]); await settle();
    expectRuntimeBoard((await read("", "feed")).value, { pending: [], plans: [], runs: [], external_worktrees: [] });
    expect((await read("", "projects")).value).toEqual(before.projects.value);
    expect((await read("", "workspaces")).value).toEqual(before.workspaces.value);
    expect((await read("project-owner", "row")).value).toEqual(before.row.value);
    expect((await read("project-owner", "project-agents")).value).toEqual(before.roster.value);
  } finally { vi.unstubAllGlobals(); }
});

it("retries a device publication raced by a runtime board observation without a head check", async () => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  deviceScopedSupported = true;
  const records = projectDeviceRecords();
  script["sync.snapshot"] = () => scopedAnswer({ watermark: "1", cursor: "device-cursor", records });
  script["sync.changes"] = () => scopedAnswer({ head: "1", cursor: "device-cursor", changes: [] });
  let entered, release;
  const requested = new Promise((resolve) => { entered = resolve; });
  const held = new Promise((resolve) => { release = resolve; });
  try {
    sync.startCacheSync(); await passesSettled(sync, "dev-1");
    const changes = [{ ...records[0], row: { ...records[0].row, name: "Caught-up device project" }, operation: "upsert", seq: "2", revision: "2" }];
    const answer = scopedAnswer({ head: "2", cursor: "device-next", changes });
    script["sync.changes"] = () => { entered(); return held; };
    bridge.call.mockClear();
    const { captureScopedSync } = await import("../src/core/scopedSyncRuntime.js");
    const recovering = captureScopedSync("dev-1"); await requested;
    const observation = runtimeBoardObservation("Runtime observation during capture");
    const { enrichDeviceRuntimeBoard } = await import("../src/core/scopedDeviceRuntime.js");
    // Call the actual cache writer without another wake, so only the existing
    // bounded retry can repair this publication's stale capture.
    await enrichDeviceRuntimeBoard("dev-1", observation, () => true);
    script["sync.changes"] = () => answer;
    release(answer); await recovering;
    await vi.waitFor(async () => {
      expectRuntimeBoard((await read("", "feed")).value, observation);
      expect((await read("", "projects")).value[0].name).toBe("Caught-up device project");
    }, { timeout: 5_000 });
    expect(calls("sync.changes").length).toBeGreaterThan(1);
    expect(calls("sync.head")).toHaveLength(0);
  } finally { release(scopedAnswer({ head: "1", cursor: "device-cursor", changes: [] })); vi.unstubAllGlobals(); }
});


it("refreshes runtime board collections after an owned revision-only board push", async () => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  deviceScopedSupported = true;
  script["sync.snapshot"] = () => scopedAnswer({ watermark: "1", cursor: "device-cursor", records: projectDeviceRecords() });
  script["sync.changes"] = () => scopedAnswer({ head: "1", cursor: "device-cursor", changes: [] });
  let observation = runtimeBoardObservation("Before board revision");
  script["board.list"] = () => observation;
  try {
    sync.startCacheSync(); await passesSettled(sync, "dev-1"); bridge.call.mockClear();
    observation = runtimeBoardObservation("After board revision");
    await registeredWatchers.find((watcher) => watcher.id === "s-inbox").onChanges([{ entity_id: "board", state: { revision: 10 } }]);
    await settle();
    expect(calls("board.list")).toHaveLength(1);
    expectRuntimeBoard((await read("", "feed")).value, observation);
    for (const method of ["project.list", "workspace.list", "agent.list"]) expect(calls(method), method).toHaveLength(0);
  } finally { vi.unstubAllGlobals(); }
});


it("runtime run bodies cannot replace device roster generations or acknowledged read marks", async () => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  deviceScopedSupported = true; projectWorkersSupported = true;
  const records = projectDeviceRecords().map((record) => record.kind === "agent" ? { ...record, row: { ...record.row,
    thread_generation_revision: "2", read_through_sequence: "5", unread_count: 0, unread_reason: null } } : record);
  script["sync.snapshot"] = () => scopedAnswer({ watermark: "1", cursor: "device-cursor", records });
  script["sync.changes"] = () => scopedAnswer({ head: "1", cursor: "device-cursor", changes: [] });
  try {
    sync.startCacheSync(); await passesSettled(sync, "dev-1");
    const stale = { ...runtimeBoardObservation("Durable run body").runs[0], run_id: "project-owner",
      pinned_agent_id: "worker", session_started_ms: 1, last_activity_ms: 2, unread_count: 2,
      agents: [{ ...expectedDeviceWorker, thread_generation_revision: "1", read_through_sequence: "0" }],
      thread: { id: "stale-thread", thread_id: "stale-thread", generation_revision: "1", item_count: 3, last_sequence: "3" } };
    await registeredWatchers.find((watcher) => watcher.id === "s-inbox").onChanges([{ entity_id: "board", state: { runs: [stale] } }]);
    await settle();
    const record = await read("", "feed");
    const { cachedFeedView } = await import("../src/core/cachedRows.js");
    const { withCacheFreshness } = await import("../src/core/cacheFreshness.js");
    const { freshestRosters } = await import("../src/core/inboxRoster.js");
    const { projectAgentEntries } = await import("../src/core/inboxProjectAgent.js");
    const { rememberProjectAgentsSupport } = await import("../src/core/projectAgentsCache.js");
    await rememberProjectAgentsSupport("dev-1", { agents: { projectWorkers: true } });
    const view = await cachedFeedView("dev-1");
    const runs = record.value.runs.map((row) => withCacheFreshness(row, record));
    const roster = freshestRosters([...view.items, ...runs])("dev-1/proj-1", "project-owner");
    const readFacts = (agents) => agents.map((agent) => ({ id: agent.id, generation: agent.thread_generation_revision,
      read: agent.read_through_sequence, unread: agent.unread_count }));
    // The owner row is pinned-only; the separate project roster is complete.
    expect(readFacts(roster.agents)).toEqual([{ id: "coordinator", generation: "2", read: "5", unread: 0 }]);
    expect(readFacts(view.projects[0].projectRoster.agents)).toEqual([
      { id: "worker", generation: "2", read: "5", unread: 0 }, { id: "coordinator", generation: "2", read: "5", unread: 0 },
    ]);
    expect(projectAgentEntries(view.projects, view.items, runs)[0].unreadCount).toBe(0);
    expect(record.value.runs[0]).toEqual({ run_id: "project-owner", project_id: "proj-1", goal: "Durable run body", state: "review",
      base_branch: "dev", base_sha: "synthetic-base-sha",
      deviceId: "dev-1", projectKey: "dev-1/proj-1" });
  } finally { vi.unstubAllGlobals(); }
});

it("normalizes absent runtime collections on a full owned board read while keeping partial push omissions", async () => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  deviceScopedSupported = true;
  script["sync.snapshot"] = () => scopedAnswer({ watermark: "1", cursor: "device-cursor", records: projectDeviceRecords() });
  script["sync.changes"] = () => scopedAnswer({ head: "1", cursor: "device-cursor", changes: [] });
  let observation = runtimeBoardObservation("Old runtime body");
  script["board.list"] = () => observation;
  try {
    sync.startCacheSync(); await passesSettled(sync, "dev-1");
    observation = { items: [], runs: [], external_worktrees: [], pending: [] };
    await sync.syncDevice("dev-1", "connection"); await passesSettled(sync, "dev-1");
    expectRuntimeBoard((await read("", "feed")).value, { pending: [], external_worktrees: [], plans: [], runs: [] });
  } finally { vi.unstubAllGlobals(); }
});

it("refreshes existing workspace runtime summaries from the owned board read without replacing directory fields", async () => {
  vi.stubGlobal("navigator", { locks: { request: vi.fn((_name, grant) => Promise.resolve(grant())) } });
  deviceScopedSupported = true;
  script["sync.snapshot"] = () => scopedAnswer({ watermark: "1", cursor: "device-cursor", records: deviceRecords() });
  script["sync.changes"] = () => scopedAnswer({ head: "1", cursor: "device-cursor", changes: [] });
  let summaries = [];
  script["board.list"] = () => ({ items: [], runs: [], pending: [], external_worktrees: [], workspace_summaries: summaries });
  try {
    sync.startCacheSync(); await passesSettled(sync, "dev-1");
    const before = (await read("", "workspaces")).value[0];
    summaries = [{ workspace_id: "workspace-1", work_summary: { total: 3, running: 1 }, can_finish: true, finish_blockers: [] },
      { workspace_id: "legacy-only", work_summary: { total: 7 }, can_finish: true }];
    await sync.syncDevice("dev-1", "connection"); await passesSettled(sync, "dev-1");
    const expected = { ...before, work_summary: summaries[0].work_summary, can_finish: true, finish_blockers: [] };
    expect((await read("", "workspaces")).value).toEqual([expected]);
    expect((await read("", "feed")).value.workspaces).toEqual([expected]);
  } finally { vi.unstubAllGlobals(); }
});
