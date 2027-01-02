// @vitest-environment jsdom
// The wire, end to end: what the bridge flushes at the subscriptions this
// module takes out is what this module applies.
//
// Every other test of the sync layer stands in for `changeEvents` so it can
// hand a flush straight to a registration. That proves what the appliers write
// and nothing about the route between the two. This file mocks nothing on that
// route: it registers the real subscriptions, dispatches a real `changes`
// frame at the real router, and reads the cache afterwards.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { announced, called, passesSettled } from "./waits.js";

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

const bridge = { call: null };

const App = { route: { name: "inbox" }, devices: [{ id: "dev-1" }] };
vi.mock("../src/appState.js", async () => ({ App: (await import("../src/app.js")).App }));
vi.mock("../src/app.js", () => ({ App }));
let lazyReads = false;
vi.mock("../src/core/scopedSyncRuntime.js", async (original) => ({
  ...await original(), lazyViewReadsEnabled: () => lazyReads,
}));

const contexts = new Map();
const stateListeners = new Set();
vi.mock("../src/core/deviceContexts.js", () => ({
  canAnswer: (context) => Boolean(context?.active()),
  contextFor: (deviceId) => contexts.get(deviceId) || null,
  liveContexts: () => [...contexts.values()],
  onDeviceStateChanged: (fn) => {
    stateListeners.add(fn);
    return () => stateListeners.delete(fn);
  },
}));

const registerDevice = (deviceId) => {
  const context = {
    deviceId,
    rpc: (...asked) => bridge.call(...asked),
    session: { device: deviceId },
    greeted: Promise.resolve(),
    cacheScope: { deviceId, active: () => true },
    active: () => contexts.get(deviceId) === context,
  };
  contexts.set(deviceId, context);
  return context;
};

let cache, sync, changeEvents;
let board = [];
let disposePushFixture = null;

const ANSWERS = {
  "board.list": () => ({ items: board }),
  "project.list": () => ({ projects: [{ project_id: "p1", name: "build" }] }),
  "workspace.list": () => ({ workspaces: [] }),
  "git.status": () => ({ head: "abc", status_key: "key-1", files: [] }),
  "git.log": () => ({ commits: [{ hash: "c1" }], newest: "c1" }),
  "git.unpushed": () => ({ base: {}, commits: [], diff_key: "d1" }),
  "term.list": () => ({ terminals: [] }),
  "fs.tree": (params) => ({ path: params.path, entries: [] }),
  "thread.page": () => ({ items: [], has_more: false }),
  "run.diff": () => ({ patch: "pulled", diff_key: "d2" }),
};

const answer = (method, params) => (ANSWERS[method] || (() => ({})))(params || {});

const settle = async () => {
  let before = -1;
  while (before !== bridge.call.mock.calls.length) {
    before = bridge.call.mock.calls.length;
    for (let turn = 0; turn < 12; turn += 1) await new Promise((done) => setTimeout(done, 0));
  }
};

/** The route that stands on the one branch the board lists. */
const BRANCH_ROUTE = { name: "branch", deviceId: "dev-1", projectId: "p1", branch: "build/login" };

const recoverySettled = async (deviceId = "dev-1") => {
  await passesSettled(sync, deviceId);
  await changeEvents.subscriptionsSettledFor(deviceId);
  await passesSettled(sync, deviceId);
};

/** The sync layer up, its subscriptions registered, and a bridge that pushes. */
const boot = async (items = [branchItem()], route = { name: "inbox" }) => {
  board = items;
  App.route = route;
  sync.startCacheSync();
  await recoverySettled();
  changeEvents.armChangeEvents({ push_events: true }, "dev-1");
};

/** One flush off the wire, at the device that sent it. */
const flush = async (items, subscriptionId = "s-inbox") => {
  changeEvents.dispatchChangeEvent({ type: "changes", subscription_id: subscriptionId, items }, "dev-1");
  await settle();
};

const calls = (method) => bridge.call.mock.calls.filter(([name]) => name === method);
const read = (entityId, kind, sub = "") => cache.readCached({ deviceId: "dev-1", entityId, kind, sub });

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  delete globalThis.navigator?.locks;
  stateListeners.clear();
  contexts.clear();
  board = [];
  lazyReads = false;
  App.route = { name: "inbox" };
  registerDevice("dev-1");
  bridge.call = vi.fn(async (method, params) => answer(method, params));
  cache = await import("../src/core/localCache.js");
  changeEvents = await import("../src/core/changeEvents.js");
  sync = await import("../src/core/cacheSync.js");
});

afterEach(() => {
  disposePushFixture?.();
  sync.stopCacheSync();
  changeEvents.resetChangeEvents();
});

it.each([2240, 87, 6103])("keeps the v1 window through shuffled event takeovers with seed %i", async (seed) => {
  const deviceId = "dev-1";
  const identity = { deviceId, entityId: "run-1", agentId: "agent-1", conversationId: "conversation-1", threadId: "thread-1" };
  const address = { deviceId, entityId: identity.entityId, kind: "thread", sub: identity.conversationId };
  const resource = "/v2/threads/thread-1/messages";
  const shape = { thread_id: identity.threadId, thread_generation_revision: 1 };
  const history = Array.from({ length: 40 }, (_, i) => ({ position: i + 1, version: i + 1, body: `Reply ${i + 1}` }));
  const message = ({ position, version, body }) => ({ type: "message", data: { id: `m${position}`, sequence: position,
    updated_sequence: version, role: "agent", body } });
  const wire = ({ position, version, body }) => ({ id: `m${position}`, position: String(position), updated_position: String(version), author: "agent", body });
  const expected = () => `c${head}`;
  const current = async () => (await cache.readCached(address)).value;
  const random = (size) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 8) % size;
  };
  let head = 40;
  let readPosition = 12;
  let subscription;
  let emit;
  let expired = false;
  let refuseCursor = null;
  let refused = 0;
  let reported = [];
  const observed = new Set();
  bridge.call = vi.fn(async (method, params) => {
    if (method === "session.hello") return { api_version: "3.24.0", capabilities: ["changes.subscriptions"], push_events: true };
    if (method === "thread.page") {
      const selected = history.filter(({ position }) => position > (params.after_sequence ?? 0));
      return { ...shape, items: selected.map(message), thread_last_sequence: head, has_more: false };
    }
    if (method === "entity.seen") {
      const { read_from_sequence: floor, read_through_sequence: through } = params;
      reported.push({ floor, through });
      if (!history.some(({ position }) => position > readPosition && position < floor)) readPosition = through;
    }
    return answer(method, params);
  });
  await changeEvents.greetBridge(bridge.call, { deviceId, beforeRefresh() {} });
  await boot();
  const [{ registerSyncThread }, { syncThreadWindow }, { followProjectedView }, { threadHtml, createThreadCache }, { markSeen }] = await Promise.all([
    import("../src/core/syncVisibleScopes.js"), import("../src/core/threadSync.js"), import("../src/core/liveProjectedView.js"),
    import("../src/core/thread.js"), import("../src/core/inboxSeen.js"),
  ]);
  const stop = registerSyncThread(() => identity);
  await recoverySettled();
  await cache.writeCached(address, { ...shape, items: history.slice(24).map(message), deliveredSequence: head, olderItemsRemain: true });
  const put = IDBObjectStore.prototype.put;
  const fault = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function(record, key) {
    if (refuseCursor && record?.value?.v2Messages?.cursor === refuseCursor) {
      refuseCursor = null;
      refused += 1;
      throw new DOMException("Refused v2 takeover write", "QuotaExceededError");
    }
    return put.call(this, record, key);
  });
  const view = followProjectedView({
    session: { onPush(listener) { emit = listener; return () => {}; }, watchStream: { binding: "b", databaseId: "db", carriedData: true,
      async request(path, method) {
        if (method === "PUT") { subscription = path.split("/").at(-1); return { read: resource }; }
        if (method !== "GET") return null;
        const since = new URL(path, "https://fixture.invalid").searchParams.get("changed_since");
        if (since && expired) { expired = false; throw Object.assign(new Error("Expired"), { httpStatus: 410 }); }
        return { ...shape, items: (since ? history.filter(({ version }) => version > Number(since.slice(1))) : history.slice(-1)).map(wire),
          change_cursor: expected() };
      } },
    }, address, threadId: identity.threadId, active: () => true,
    bootstrap: (options) => syncThreadWindow({ ...identity, ...options, address, call: bridge.call }),
  });
  const changed = (fields = {}) => emit({ ...fields, type: "changed", resource, subscription });
  const assertWindow = async () => {
    const held = await current();
    const panel = document.createElement("div");
    panel.innerHTML = threadHtml(held);
    const visible = [...panel.querySelectorAll(".thread-items > [data-sequence]")].map((row) => Number(row.dataset.sequence));
    const pager = createThreadCache();
    pager.seedWindow(held);
    const floor = pager.windowFloorSequence();
    const through = visible.at(-1);
    expect(floor).toBe(25);
    expect(visible).toEqual(history.map(({ position }) => position).filter((position) => position >= floor && position <= through));
    for (const position of visible) observed.add(position);
    await markSeen(identity.entityId, identity.agentId, floor, through, identity.threadId, deviceId);
    expect(reported.at(-1)).toEqual({ floor, through });
    expect(history.every(({ position }) => position <= 12 || position > readPosition || observed.has(position))).toBe(true);
  };
  const reply = () => { const row = { position: ++head, version: head, body: `Reply ${head}` }; history.push(row); return row; };
  const waitForCursor = () => vi.waitFor(async () => {
    const held = (await current()).v2Messages;
    expect(held?.cursor).toBe(expected());
    expect(held.pending).toBeUndefined();
  }, { timeout: 3000 });
  const operations = [
    async () => {
      const prior = (await current()).deliveredSequence;
      const row = history[12];
      row.version = ++head;
      row.body = "Legacy edit below the visible floor";
      await flush([{ entity_id: identity.entityId, thread: [{ agent_id: identity.agentId, conversation_id: identity.conversationId,
        ...shape, since_sequence: prior, last_sequence: head, items: [message(row)],
      }] }], "s-thread");
      expect((await current()).deliveredSequence).toBe(head);
      await assertWindow();
      await changed();
    },
    async () => { const prior = (await current()).v2Messages.cursor; const item = reply();
      await changed({ before: prior, after: expected(), data: { items: [wire(item)] } }); },
    async () => { const row = history[random(11) + 12]; row.version = ++head; row.body = "Edited below the visible floor"; await changed(); },
    async () => { const prior = (await current()).deliveredSequence; const row = reply();
      await flush([{ entity_id: identity.entityId, thread: [{ agent_id: identity.agentId, conversation_id: identity.conversationId,
        ...shape, since_sequence: prior, last_sequence: head, items: [message(row)],
      }] }], "s-thread");
      expect((await current()).deliveredSequence).toBe(head);
      await changed(); },
    async () => { expired = true; reply(); await changed(); },
    async () => { reply(); refuseCursor = expected(); await changed(); },
  ];
  try {
    expect(await view.ready).toBe(true);
    const order = [...operations.keys(), ...Array.from({ length: 5 }, () => random(operations.length))];
    while (order.length) {
      const operation = order.splice(random(order.length), 1)[0];
      await operations[operation]();
      await waitForCursor();
      await assertWindow();
    }
    expect(refused).toBeGreaterThan(0);
    expect(reported.every(({ floor }) => floor === 25)).toBe(true);
    expect(readPosition).toBe(12);
  } finally {
    view.dispose();
    fault.mockRestore();
    stop();
  }
}, 30_000);

it("keeps one watch pair across settled passes and follows the next chat before another pass", async () => {
  lazyReads = true;
  const deviceId = "dev-1";
  const context = contexts.get(deviceId);
  const live = new Map();
  const recent = [];
  const closing = new Set();
  let maxActive = 0;
  const opening = {};
  const identity = (agentId) => ({ deviceId, entityId: "run-1", agentId, conversationId: agentId, threadId: `thread-${agentId}` });
  Object.assign(context.session, {
    bridgeEpoch: { current: () => ({ opening }) },
    onPush: () => () => {},
    onClose(fn) { closing.add(fn); return () => closing.delete(fn); },
    watchStream: { binding: "b", databaseId: "db", carriedData: true, async request(path, method, body) {
      if (method === "PUT") {
        const target = body.thread_id || body.agent_id;
        recent.push([method, target]);
        live.set(path, target);
        maxActive = Math.max(maxActive, live.size);
        return { read: body.thread_id ? `/v2/threads/${body.thread_id}/messages` : `/v2/agents/${body.agent_id}` };
      }
      if (method === "DELETE") {
        await Promise.resolve();
        recent.push([method, live.get(path)]);
        live.delete(path);
        return null;
      }
      return { items: [], change_cursor: "c0", sync_cursor: "c0", thread_generation_revision: 1 };
    } },
  });
  bridge.call = vi.fn(async (method, params) => {
    if (method === "session.hello") return { api_version: "3.24.0", capabilities: ["changes.subscriptions"], push_events: true };
    if (method === "thread.page") return { items: [], has_more: false, thread_last_sequence: 0,
      thread_id: params.thread_id, thread_generation_revision: 1 };
    return answer(method, params);
  });
  await changeEvents.greetBridge(bridge.call, { deviceId, beforeRefresh() {} });
  const { registerSyncThread } = await import("../src/core/syncVisibleScopes.js");
  let stop = registerSyncThread(() => identity("a"));
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  try {
    const row = branchItem({ agents: ["a", "b"].map((agent) => ({ id: agent, thread_id: `thread-${agent}` })) });
    await cache.writeCached({ deviceId, entityId: "run-1", kind: "row" }, row);
    await boot([row]);
    await vi.waitFor(() => expect([...live.values()].sort()).toEqual(["a", "thread-a"]));
    await recoverySettled();
    expect(sync.passInFlight(deviceId)).toBeNull();
    stop();
    stop = registerSyncThread(() => identity("b"));
    await vi.waitFor(() => expect([...live.values()].sort()).toEqual(["b", "thread-b"]));
    const firstB = recent.findIndex(([, target]) => target === "b" || target === "thread-b");
    expect(recent.slice(0, firstB).filter(([method]) => method === "DELETE").map(([, target]) => target).sort())
      .toEqual(["a", "thread-a"]);
    for (let visit = 0; visit < 40; visit += 1) {
      hidden.mockReturnValue(true);
      document.dispatchEvent(new Event("visibilitychange"));
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event("visibilitychange"));
      await recoverySettled();
      expect([...live.values()].sort()).toEqual(["b", "thread-b"]);
    }
    expect(recent.filter(([method]) => method === "PUT")).toHaveLength(4);
    expect(maxActive).toBe(2);
    for (const fn of [...closing]) fn();
    await vi.waitFor(() => expect(live.size).toBe(0));
  } finally {
    hidden.mockRestore();
    stop();
  }
}, 120_000);

async function watchRotationFixture({ deleteWatch = async () => {} } = {}) {
  lazyReads = true;
  const deviceId = "dev-1";
  const live = new Map();
  const accepted = new Set();
  const opaque = new Set();
  const pushListeners = new Set();
  const pages = new Map();
  const opening = {};
  const identity = (agentId) => ({ deviceId, entityId: "run-1", agentId, conversationId: agentId, threadId: `thread-${agentId}` });
  let maxActive = 0;
  const request = vi.fn(async (path, method, body) => {
    if (method === "PUT") {
      if (!/\/watch-seq:[1-9][0-9]*$/.test(path)) {
        if (opaque.size === 512) throw Object.assign(Error("Watch ID limit"), { httpStatus: 429, code: "overloaded" });
        opaque.add(path);
      }
      const target = body.thread_id || body.agent_id;
      accepted.add(path);
      live.set(path, target);
      maxActive = Math.max(maxActive, live.size);
      return { read: body.thread_id ? `/v2/threads/${target}/messages` : `/v2/agents/${target}` };
    }
    if (method === "DELETE") {
      await deleteWatch(path, live.get(path));
      live.delete(path);
      return null;
    }
    return { items: [], change_cursor: "c0", sync_cursor: "c0", thread_generation_revision: 1 };
  });
  Object.assign(contexts.get(deviceId).session, {
    bridgeEpoch: { current: () => ({ opening }) },
    onPush(fn) { pushListeners.add(fn); return () => pushListeners.delete(fn); },
    watchStream: { binding: "b", databaseId: "db", carriedData: true, request },
  });
  bridge.call = vi.fn(async (method, params) => {
    if (method === "session.hello") return { api_version: "3.24.0", capabilities: ["changes.subscriptions"], push_events: true };
    if (method === "thread.page") {
      const items = pages.get(params.thread_id) || [];
      return { items: items.filter(({ data }) => data.sequence > (params.after_sequence || 0)),
        has_more: false, thread_last_sequence: items.length, thread_id: params.thread_id, thread_generation_revision: 1 };
    }
    return answer(method, params);
  });
  await changeEvents.greetBridge(bridge.call, { deviceId, beforeRefresh() {} });
  const { registerSyncThread } = await import("../src/core/syncVisibleScopes.js");
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  let stop;
  const select = (agent) => {
    stop?.();
    stop = registerSyncThread(() => identity(agent), () => !document.hidden);
  };
  const visibility = (value) => {
    hidden.mockReturnValue(value);
    document.dispatchEvent(new Event("visibilitychange"));
  };
  const see = (targets) => vi.waitFor(() => expect([...live.values()].sort()).toEqual(targets), { interval: 5 });
  const current = async (agent) => (await read("run-1", "thread", agent))?.value;
  const watchId = (target) => [...live].find(([, name]) => name === target)?.[0].split("/").at(-1);
  const emit = async (event) => Promise.all([...pushListeners].map((push) => push(event)));
  const stopFixture = () => { stop?.(); hidden.mockRestore(); focused.mockRestore(); };
  select("a");
  const row = branchItem({ agents: ["a", "b"].map((agent) => ({ id: agent, conversation_id: agent, thread_id: `thread-${agent}` })) });
  await cache.writeCached({ deviceId, entityId: "run-1", kind: "row" }, row);
  await boot([row]);
  return { select, visibility, see, accepted, maxActive: () => maxActive, stop: stopFixture, current, watchId, pages, emit, request };
}

it("keeps allocating a watch pair on one binding past 512 distinct IDs", async () => {
  const fixture = await watchRotationFixture();
  try {
    await fixture.see(["a", "thread-a"]);
    for (let visit = 0; visit < 130; visit += 1) {
      const agent = visit % 2 ? "a" : "b";
      const pair = [agent, `thread-${agent}`];
      fixture.select(agent);
      await fixture.see(pair);
      fixture.visibility(true);
      await fixture.see([]);
      fixture.visibility(false);
      await fixture.see(pair);
    }
    expect(fixture.accepted.size).toBe(522);
    expect(fixture.maxActive()).toBe(2);
  } finally {
    fixture.stop();
  }
}, 30_000);

it.each([
  { code: "timeout" },
  { code: "overloaded", httpStatus: 429 },
])("delivers the next reply once through v1 while a watch DELETE reports $code", async (failure) => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let failed = false;
  const fixture = await watchRotationFixture({
    async deleteWatch(_path, name) {
      if (name !== "thread-a" || failed) return;
      failed = true;
      await held;
      throw Object.assign(Error(failure.code), failure);
    },
  });
  const first = { type: "message", data: { id: "reply-1", sequence: 1, updated_sequence: 1, role: "agent", body: "Reply while DELETE waited" } };
  const eventually = (assertion) => vi.waitFor(assertion, { timeout: 3000, interval: 5 });
  try {
    await fixture.see(["a", "thread-a"]);
    const retired = fixture.watchId("thread-a");
    fixture.select("b");
    await eventually(() => expect(failed).toBe(true));
    expect(fixture.watchId("thread-b")).toBeUndefined();
    fixture.pages.set("thread-b", [first]);
    await flush([{ entity_id: "run-1", thread: [{
      agent_id: "b", conversation_id: "b", thread_id: "thread-b", thread_generation_revision: 1,
      since_sequence: 0, last_sequence: 1, items: [first],
    }] }], "s-thread");
    expect((await fixture.current("b")).items.map(({ data }) => data.id)).toEqual(["reply-1"]);

    release();
    await fixture.see(["b", "thread-b"]);
    await eventually(async () => {
      const projection = (await fixture.current("b")).v2Messages;
      expect(projection?.cursor).toBe("c0");
      expect(projection.pending).toBeUndefined();
    });
    expect((await fixture.current("b")).items.map(({ data }) => data.id)).toEqual(["reply-1"]);
    fixture.select("a");
    await fixture.see(["a", "thread-a"]);
    await eventually(async () => expect((await fixture.current("a")).v2Messages?.cursor).toBe("c0"));
    expect(fixture.watchId("thread-a")).not.toBe(retired);
    await fixture.emit({
      type: "changed", subscription: retired, resource: "/v2/threads/thread-a/messages", before: "c0", after: "late",
      data: { items: [{ id: "late", position: "1", author: "agent", body: "Retired watch" }] },
    });
    expect((await fixture.current("a")).v2Messages.cursor).toBe("c0");
  } finally {
    release();
    fixture.stop();
  }
});

describe("a flush arriving at the real subscriptions", () => {
  it.each(["webrtc", "http"])("delivers every routed source's terminal pushes and keeps the mounted thread live over %s", async (transport) => {
    const http = transport === "http";
    const sources = ["one", "two", "three"].map((id) => ({ id, path: `/${id}` }));
    const offRoute = Array.from({ length: 8 }, (_, index) => ({ id: `other-${index}`, path: `/other-${index}` }));
    const projects = [{ project_id: "elsewhere", sources: offRoute }, { project_id: "p1", sources }];
    const agent = { id: "agent-1", conversation_id: "conversation-1" };
    const held = new Map();
    let published = false;
    lazyReads = true;
    contexts.get("dev-1").session.transport = transport;
    bridge.call = vi.fn(async (method, spec) => {
      if (method === "session.hello") return {
        api_version: "3.24.0", push_events: true,
        capabilities: ["changes.subscriptions", "changes.projectSources", "term.projectSources"],
        changes: { kinds: ["state", "thread", "terminals"] },
      };
      if (method === "changes.unsubscribe") return held.delete(spec.subscription_id);
      if (method === "changes.subscribe") {
        if (http && held.size === 8 && !held.has(spec.subscription_id)) throw Object.assign(Error("no capacity"), { code: "busy" });
        held.set(spec.subscription_id, spec);
        return {};
      }
      if (method === "project.list") return { projects };
      if (method === "thread.page" && published) return {
        items: [{ id: "message", type: "message", data: { sequence: 1, role: "agent", body: "live reply" } }],
        has_more: false, thread_last_sequence: 1,
      };
      return answer(method, spec);
    });
    await changeEvents.greetBridge(bridge.call, { deviceId: "dev-1", beforeRefresh: http ? () => {} : undefined });
    await boot([branchItem({ agents: [agent] })]);

    const { registerSyncThread } = await import("../src/core/syncVisibleScopes.js");
    const { directoryCacheId } = await import("../src/core/directoryScope.js");
    const stop = registerSyncThread(() => ({ deviceId: "dev-1", entityId: "run-1", agentId: agent.id, conversationId: agent.conversation_id }));
    try {
      App.route = BRANCH_ROUTE;
      sync.routeChanged();
      const terminalWatches = () => [...held.values()].filter(({ scope }) => scope.kind === "project_source");
      const routedWatches = () => terminalWatches().filter(({ scope }) => scope.project_id === "p1");
      await announced(changeEvents.onSubscriptionHeld, () => routedWatches().length === sources.length);
      await changeEvents.subscriptionsSettled();
      expect(routedWatches().map(({ scope }) => scope.source_id)).toEqual(sources.map(({ id }) => id));
      expect(held.get("s-thread")?.scope).toEqual({ kind: "entity", id: "run-1" });
      expect(terminalWatches()).toHaveLength(http ? 4 : sources.length + offRoute.length);
      for (const tabs of [[{ term_id: "created-elsewhere" }], []]) {
        for (const spec of routedWatches()) {
          const { kind, ...scope } = spec.scope;
          await flush([{ project_source: scope, terminals: { tabs } }], spec.subscription_id);
          expect((await read(directoryCacheId(scope), "terminals"))?.value.tabs).toEqual(tabs);
        }
      }
      bridge.call.mockClear();
      published = true;
      await flush([{ entity_id: "run-1", thread: [{ agent_id: agent.id, conversation_id: agent.conversation_id, last_sequence: 1 }] }], "s-thread");
      expect((await read("run-1", "thread", agent.conversation_id))?.value.items[0]?.data.body).toBe("live reply");
      expect(calls("thread.page")).toHaveLength(1);
    } finally {
      stop();
    }
  });

  it("syncs and retains the conversation of an unwatched workspace run", async () => {
    const hiddenRun = {
      run_id: "run-quiet", project_id: "p1", state: "building",
      agents: [{ id: "ag-quiet", conversation_id: "conv-quiet", watched: false }],
    };
    bridge.call = vi.fn(async (method, params) => {
      if (method === "board.list") return { items: [], runs: [hiddenRun] };
      if (method === "workspace.list") return { workspaces: [{
        id: "ws-quiet", workspace_id: "ws-quiet", project_id: "p1", name: "Quiet work", entity_id: "run-quiet",
      }] };
      if (method === "thread.page") return {
        items: [{ id: "m-1", type: "message", data: { sequence: 1, role: "agent", body: "cached reply" } }],
        has_more: false, thread_total: 1, thread_last_sequence: 1,
      };
      return answer(method, params);
    });
    await cache.writeCached({ deviceId: "dev-1", entityId: "run-quiet", kind: "row" }, {
      ...hiddenRun, agents: [{ id: "ag-previously-watched", watched: true }],
    });
    await new Promise((done) => setTimeout(done, 2));

    await boot([], { name: "workspace", deviceId: "dev-1", projectId: "p1", workspaceId: "ws-quiet" });

    expect(calls("thread.page").map(([, params]) => params)).toContainEqual(expect.objectContaining({
      entity_id: "run-quiet", agent_id: "ag-quiet",
    }));
    expect((await read("run-quiet", "thread", "conv-quiet")).value.items[0].data.body).toBe("cached reply");
    expect(await read("run-quiet", "row")).toBeUndefined();
  });

  it("writes the row a state item carries", async () => {
    await boot();
    await flush([{ entity_id: "run-1", state: { ...branchItem(), state: "review" } }]);
    expect((await read("run-1", "row")).value.state).toBe("review");
  });

  it("lets go of the data of an entity the board item says left", async () => {
    await boot();
    expect(await read("run-1", "status")).toBeTruthy();
    await flush([{ entity_id: "board", state: { revision: 4, removed: ["run-1"] } }]);
    expect(await read("run-1", "status")).toBeUndefined();
  });

  // The rail is the `feed` record's list with each row's own record laid over
  // it (core/taskFeed.js), so a row survives in it until BOTH are gone. A
  // branch deleted on another machine is named in `removed` and in no `state`
  // item — there is no finished state to report for something that is not
  // there — so the push is the only word this tab gets.
  it("takes the row off the rail when the board item says the entity left", async () => {
    await boot();
    expect((await read("run-1", "row")).value).toBeTruthy();
    await flush([{ entity_id: "board", state: { revision: 4, removed: ["run-1"] } }]);
    expect(await read("run-1", "row")).toBeUndefined();
    expect((await read("", "feed")).value.items).toEqual([]);
  });

  it("applies it once, though all three subscriptions cover the workspace", async () => {
    await boot([branchItem()], BRANCH_ROUTE);
    bridge.call.mockClear();
    await flush(
      [{ entity_id: "run-1", git: { log: { commits: [{ hash: "h7", ahead_of_base: true }], newest: "h7" } } }],
      "s-active:run-1",
    );
    expect(calls("git.show")).toHaveLength(1);
  });

  it("re-lists a walked directory once for one flush", async () => {
    await cache.writeCached({ deviceId: "dev-1", entityId: "run-1", kind: "tree", sub: "src" }, { path: "src", entries: [] });
    await boot([branchItem()], BRANCH_ROUTE);
    bridge.call.mockClear();
    await flush(
      [{ entity_id: "run-1", files: { paths: ["src/a.js"], truncated: false, root: { path: "", entries: [] } } }],
      "s-background",
    );
    expect(calls("fs.tree").filter(([, params]) => params.path === "src")).toHaveLength(1);
  });

  // Task #58: the harnesses out of usage on the device, from the whole read
  // and from the board item that says the list moved — through the real sync
  // path, so a key read from the wrong place fails here.
  it("holds the usage limits the board lists, and the ones a board item carries", async () => {
    const limit = {
      harness: "claude_adk",
      since: "2026-09-20T21:30:47Z",
      resets_at: "2026-09-20T22:20:00Z",
      said: "You've hit your session limit · resets 6:20pm (America/New_York)",
    };
    bridge.call = vi.fn(async (method, params) =>
      method === "board.list" ? { items: board, usage_limits: [limit] } : answer(method, params));
    await boot();
    const limits = await import("../src/core/usageLimits.js");
    expect(limits.usageLimitsOf("dev-1")).toEqual([limit]);

    await flush([{ entity_id: "board", state: { revision: 6, removed: ["run-9"] } }]);
    expect(limits.usageLimitsOf("dev-1")).toEqual([limit]);

    await flush([{ entity_id: "board", state: { revision: 7, usage_limits: [] } }]);
    expect(limits.usageLimitsOf("dev-1")).toEqual([]);
  });

  it("writes the lists a board item carries", async () => {
    await boot();
    await flush([{ entity_id: "board", state: { revision: 5, projects: [{ project_id: "p2", name: "relaydb" }] } }]);
    expect((await read("", "projects")).value).toEqual([
      expect.objectContaining({ id: "p2", deviceId: "dev-1" }),
    ]);
  });
});

// #142: the bridge starts a subscription empty and records a change only for
// the subscriptions it holds when the change happens (bridge/src/changes.rs).
// A pass that read the board before its subscriptions were held lost whatever
// changed in between: not in the snapshot, and pushed to nobody.
describe("a pass racing the wire", () => {
  const HELLO = {
    api_version: "3.24.0",
    capabilities: ["changes.subscriptions", "requests.priority", "errors.codes"],
    push_events: true,
    changes: { subscriptions: true, kinds: ["state", "thread", "git", "files", "terminals", "tasks"], items: "bodies" },
  };

  /** A bridge that holds subscriptions the way the real one does, and a board
   *  that moves when the test says so: `during(method, change)` runs `change`
   *  the first time `method` is asked, before it answers. */
  const subscribingBridge = () => {
    const held = new Set();
    const subscriptions = new Map();
    const pendingSubscriptions = new Set();
    const subscriptionListeners = new Set();
    const latestSubscription = new Map();
    let subscriptionGeneration = 0;
    const pending = new Map();
    const overrides = new Map();
    const gates = new Map();
    const wire = {
      held,
      subscriptions,
      pendingSubscriptions,
      get subscriptionGeneration() { return subscriptionGeneration; },
      onSubscription(listener) {
        subscriptionListeners.add(listener);
        return () => subscriptionListeners.delete(listener);
      },
      during: (method, change) => pending.set(method, change),
      /** Answer `method` this way from now on; a throw is a refusal. */
      answering: (method, reply) => overrides.set(method, reply),
      /** Hold every answer to `method` (the bridge still does the work) until
       *  the returned function is called. */
      hold: (method, match = () => true) => {
        let open;
        const opened = new Promise((done) => { open = done; });
        gates.set(method, { opened, match, open });
        return () => {
          gates.delete(method);
          open();
        };
      },
      releaseAll: () => {
        for (const gate of gates.values()) gate.open();
        gates.clear();
      },
      /** What the bridge pushes for one entity's row: to `s-inbox`, if it is held. */
      pushRow: (entityId) => {
        if (!held.has("s-inbox")) return;
        const state = structuredClone(board.find((row) => row.run_id === entityId));
        changeEvents.dispatchChangeEvent({ type: "changes", subscription_id: "s-inbox", items: [{ entity_id: entityId, state }] }, "dev-1");
      },
    };
    const announceSubscription = (phase, request, error = null) => {
      subscriptionGeneration += 1;
      for (const listener of [...subscriptionListeners]) listener({ phase, request, error });
    };
    const makeSubscriptionRequest = (method, params) => {
      if (method !== "changes.subscribe" && method !== "changes.unsubscribe") return null;
      const request = { method, spec: structuredClone(params), session: contexts.get("dev-1")?.session, call: bridge.call };
      pendingSubscriptions.add(request);
      latestSubscription.set(params.subscription_id, request);
      subscriptions.delete(params.subscription_id);
      announceSubscription("request", request);
      return request;
    };
    const acceptSubscription = (request) => {
      if (!request || request.method !== "changes.subscribe") return;
      const id = request.spec.subscription_id;
      if (latestSubscription.get(id) === request) subscriptions.set(id, request);
    };
    const settleSubscription = (request, error) => {
      if (!request) return;
      pendingSubscriptions.delete(request);
      announceSubscription("response", request, error);
    };
    const reply = async (method, params) => {
      const request = makeSubscriptionRequest(method, params);
      let error = null;
      try {
        const answered = await respond(method, params);
        const gate = gates.get(method);
        if (gate?.match(params)) await gate.opened;
        acceptSubscription(request);
        return answered;
      } catch (refusal) { error = refusal; throw refusal; }
      finally { settleSubscription(request, error); }
    };
    const respond = async (method, params) => {
      if (method === "session.hello") return HELLO;
      if (overrides.has(method)) {
        const overridden = overrides.get(method)(params);
        if (overridden !== undefined) return overridden;
      }
      if (method === "changes.subscribe") held.add(params.subscription_id);
      if (method === "changes.unsubscribe") held.delete(params.subscription_id);
      if (method === "board.list") {
        const listed = { items: structuredClone(board) };
        pending.get(method)?.();
        pending.delete(method);
        return listed;
      }
      const change = pending.get(method);
      pending.delete(method);
      change?.();
      return answer(method, params);
    };
    bridge.call = vi.fn(reply);
    return wire;
  };

  /** This one push fixture must finish recovery under acknowledged coverage
   * before adding its open file. RPC quiet and the wire's early held set are
   * neither an acknowledgment nor successful pass completion. */
  function beginPushFixture(wire) {
    const deviceId = "dev-1";
    const context = contexts.get(deviceId), session = context?.session, call = bridge.call;
    const expected = new Map([
      ["s-inbox", { scope: { kind: "all" }, kinds: ["state", "thread", "tasks"], mode: "realtime", priority: "foreground" }],
      ["s-background", { scope: { kind: "all" }, kinds: ["git", "files", "terminals"], mode: { batch_ms: sync.BACKGROUND_COOLDOWN_MS }, priority: "background" }],
    ]);
    const managerHeld = new Map(), passes = new Map();
    let generation = 0, seal = null, disposed = false, visibilityChanged = false;
    let rejectFailure;
    const failed = new Promise((_, reject) => { rejectFailure = reject; });
    failed.catch(() => {});
    const ownerCurrent = () => {
      expect(disposed, "push fixture was disposed").toBe(false);
      expect(visibilityChanged, "visibility changed during the closed push fixture").toBe(false);
      expect(contexts.get(deviceId), "push fixture context changed").toBe(context);
      expect(context?.session, "push fixture session changed").toBe(session);
      expect(bridge.call, "push fixture caller changed").toBe(call);
    };
    const observePass = (pass) => {
      if (!pass || passes.has(pass)) return;
      const observed = pass.then((result) => {
        passes.get(pass).result = result;
        if (!disposed) observePass(sync.passInFlight(deviceId));
        expect(result, "push fixture recovery pass failed or stood down").toBe(true);
      });
      passes.set(pass, { promise: observed, result: null });
      observed.catch(rejectFailure);
    };
    const stopWire = wire.onSubscription(({ request }) => {
      const id = request.spec.subscription_id;
      if (!expected.has(id)) return;
      generation += 1;
      managerHeld.delete(id);
    });
    const stopHeld = changeEvents.onSubscriptionHeld((device, id) => {
      if (device !== deviceId || !expected.has(id)) return;
      generation += 1;
      managerHeld.set(id, wire.subscriptions.get(id));
      // The manager's subsequent listener can install a successor in this
      // same callback stack. Observe it after every listener has returned.
      queueMicrotask(() => { if (!disposed) observePass(sync.passInFlight(deviceId)); });
    });
    // Visibility is the remaining independent pass trigger in this fixture.
    // Reject setup without suppressing or replacing its production listener.
    const rejectVisibility = () => {
      visibilityChanged = true;
      rejectFailure(new Error("visibility changed during the closed push fixture"));
    };
    document.addEventListener("visibilitychange", rejectVisibility, true);
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      stopWire();
      stopHeld();
      document.removeEventListener("visibilitychange", rejectVisibility, true);
      wire.releaseAll();
      if (disposePushFixture === dispose) disposePushFixture = null;
      rejectFailure(new Error("push fixture disposed"));
    };
    disposePushFixture = dispose;
    const coverageCurrent = () => {
      ownerCurrent();
      expect([...wire.pendingSubscriptions].filter((request) => expected.has(request.spec.subscription_id)), "subscription acknowledgments still pending").toEqual([]);
      for (const [id, spec] of expected) {
        const acknowledged = wire.subscriptions.get(id);
        expect(acknowledged, `no successful ${id} acknowledgment`).toBeTruthy();
        expect(acknowledged.session).toBe(session);
        expect(acknowledged.call).toBe(call);
        expect(acknowledged.spec).toEqual({ subscription_id: id, ...spec });
        expect(managerHeld.get(id), `${id} not acknowledged by the subscription manager`).toBe(acknowledged);
        expect(wire.held.has(id)).toBe(true);
      }
    };
    const assertCurrent = () => {
      coverageCurrent();
      expect(seal, "push fixture is not ready").toBeTruthy();
      expect(generation, "coverage changed after push fixture readiness").toBe(seal.generation);
      expect(sync.passInFlight(deviceId), "a recovery pass started after readiness").toBeNull();
      expect(passes.size, "a recovery pass was observed after readiness").toBe(seal.passes.length);
      for (const { result } of passes.values()) expect(result).toBe(true);
    };
    try {
      sync.startCacheSync();
      const initial = sync.passInFlight(deviceId);
      expect(initial, "this synchronous fixture did not start its initial pass").toBeTruthy();
      observePass(initial);
      const ready = (async () => {
        // startCacheSync installs the pass synchronously; that pass registers
        // watchers after its awaited greeting. Do not mistake the earlier,
        // empty subscription chain for completed coverage.
        await Promise.race([passes.get(initial).promise, failed]);
        for (;;) {
          const candidate = generation;
          await Promise.race([changeEvents.subscriptionsSettledFor(deviceId), failed]);
          ownerCurrent();
          if (candidate !== generation) continue;
          coverageCurrent();
          for (const { promise } of passes.values()) await Promise.race([promise, failed]);
          for (let pass = sync.passInFlight(deviceId); pass; pass = sync.passInFlight(deviceId)) {
            observePass(pass);
            await Promise.race([passes.get(pass).promise, failed]);
          }
          await Promise.race([changeEvents.subscriptionsSettledFor(deviceId), failed]);
          ownerCurrent();
          if (candidate !== generation) continue;
          coverageCurrent();
          seal = Object.freeze({ context, session, generation, passes: Object.freeze([...passes.keys()]) });
          assertCurrent();
          return seal;
        }
      })();
      ready.catch(() => {});
      return { initial, ready, assertCurrent, dispose };
    } catch (error) { dispose(); throw error; }
  }

  /** The rail as the feed hands it out, read from the records the pass wrote. */
  const watchFeed = async () => {
    const feed = await import("../src/core/taskFeed.js");
    let view = null;
    const stop = feed.subscribeFeed((snapshot) => { view = snapshot; });
    await feed.startFeed();
    return {
      agentsOf: (entityId) => view?.items.find((row) => row.run_id === entityId)?.agents.map((agent) => agent.id),
      stop: () => { stop(); feed.stopFeed(); },
    };
  };

  /** A git status the bridge answers from `head.now`. */
  const movingHead = (wire) => {
    const head = { now: "before" };
    wire.answering("git.status", () => ({ head: head.now, status_key: head.now, files: [] }));
    return head;
  };
  const headOf = async (entityId) => (await read(entityId, "status"))?.value.head;

  // Keep short fixture timers running while advancing the product's bounded
  // subscription wait. IndexedDB keeps its own immediate-task scheduler.
  async function startWithExpiredSubscriptionWait(beforeExpiry = () => {}) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      sync.startCacheSync();
      await settle();
      beforeExpiry();
      await vi.advanceTimersByTimeAsync(sync.GREETING_WAIT_MS);
    } finally {
      vi.useRealTimers();
    }
    await settle();
  }
  const cacheSomething = () => cache.writeCached({ deviceId: "dev-1", entityId: "", kind: "feed" }, { items: [branchItem()] });

  const agentsOf = async (entityId) => (await read(entityId, "row"))?.value.agents.map((agent) => agent.id);
  const withAgents = (...ids) => branchItem({ agents: ids.map((id) => ({ id })) });

  const greet = () => changeEvents.greetBridge(bridge.call, { deviceId: "dev-1" });

  it("asks for nothing until the bridge holds its subscriptions, where there is something cached to show", async () => {
    await cacheSomething();
    subscribingBridge();
    const heard = [];
    const answering = bridge.call;
    bridge.call = vi.fn(async (method, params) => {
      heard.push(`asked ${method}`);
      // A subscribe the bridge is slow to answer: the pass must wait it out.
      if (method === "changes.subscribe") await new Promise((done) => setTimeout(done, 20));
      const answered = await answering(method, params);
      heard.push(`answered ${method}`);
      return answered;
    });
    await greet();
    sync.startCacheSync();
    await settle();
    await new Promise((done) => setTimeout(done, 60));
    await settle();

    const lastSubscribeAnswered = heard.lastIndexOf("answered changes.subscribe");
    expect(lastSubscribeAnswered).toBeGreaterThan(-1);
    expect(heard.indexOf("asked board.list")).toBeGreaterThan(lastSubscribeAnswered);
  });

  it("does not lose an agent added while a restarted pass fills workspace details", async () => {
    const wire = subscribingBridge();
    await greet();
    board = [withAgents("ag-1")];
    App.route = BRANCH_ROUTE;
    sync.startCacheSync();
    await settle();
    expect(wire.held.has("s-inbox")).toBe(true);

    wire.during("git.status", () => {
      board = [withAgents("ag-1", "ag-2")];
      wire.pushRow("run-1");
    });
    sync.startCacheSync(); // what gate.restartCacheReaders does on hand-back
    await settle();

    expect(await agentsOf("run-1")).toEqual(["ag-1", "ag-2"]);
  });

  it("reads at once where the cache holds nothing, and again once its subscriptions land", async () => {
    const wire = subscribingBridge();
    const head = movingHead(wire);
    await greet();
    board = [branchItem()];
    const answerSubscribes = wire.hold("changes.subscribe");
    sync.startCacheSync();
    await settle();

    await called(bridge.call, () => calls("board.list").length === 1);
    await passesSettled(sync, "dev-1");
    expect(calls("board.list")).toHaveLength(1);
    expect(await headOf("run-1")).toBe("before");

    // Changed before the bridge was recording anything for this device.
    head.now = "after";
    answerSubscribes();
    await settle();

    await called(bridge.call, () => calls("board.list").length >= 2);
    await passesSettled(sync, "dev-1");
    expect(await headOf("run-1")).toBe("after");
    expect(calls("board.list")).toHaveLength(2);
  });

  it("reads again once a refused subscription is taken on", async () => {
    const wire = subscribingBridge();
    const head = movingHead(wire);
    let refusing = true;
    wire.answering("changes.subscribe", (params) => {
      if (refusing && params.subscription_id === "s-background") throw Object.assign(new Error("busy"), { code: "busy" });
    });
    const extra = changeEvents.watchChanges({ deviceId: "dev-1", scope: "all", kinds: ["state"], refresh() {} });
    await greet();
    board = [branchItem()];
    sync.startCacheSync();
    await settle();
    expect(wire.held.has("s-background")).toBe(false);

    head.now = "after";
    refusing = false;
    const acknowledged = announced(changeEvents.onSubscriptionHeld, () => wire.held.has("s-background"));
    extra.dispose();
    await acknowledged;
    await settle();
    expect(wire.held.has("s-background")).toBe(true);

    expect(await headOf("run-1")).toBe("after");
  });

  it.each(["s-inbox", "s-background"])("reads the missed change when %s outlasts the wait", async (id) => {
    await cacheSomething();
    const wire = subscribingBridge();
    const head = movingHead(wire);
    await greet();
    board = [withAgents("ag-1")];
    const answer = wire.hold("changes.subscribe", (params) => params.subscription_id === id);
    await startWithExpiredSubscriptionWait(() => expect(calls("board.list")).toHaveLength(0));
    await called(bridge.call, () => calls("board.list").length > 0);
    await passesSettled(sync, "dev-1");
    expect(calls("board.list")).toHaveLength(1);
    expect(await headOf("run-1")).toBe("before");
    expect(await agentsOf("run-1")).toEqual(["ag-1"]);
    // The other watch can already be live. Miss a change covered by
    // precisely the watch that has yet to acknowledge its subscription.
    if (id === "s-background") head.now = "after";
    else board = [withAgents("ag-1", "ag-2")];
    answer();
    await recoverySettled();

    if (id === "s-background") expect(await headOf("run-1")).toBe("after");
    else expect(await agentsOf("run-1")).toEqual(["ag-1", "ag-2"]);
  }, 30000);

  it("does not let the board it read overwrite a row pushed while the lists were out", async () => {
    const wire = subscribingBridge();
    await greet();
    board = [withAgents("ag-1")];
    // board.list has answered with one agent; the second lands before the
    // project list does, and is pushed at once.
    wire.during("project.list", () => {
      board = [withAgents("ag-1", "ag-2")];
      wire.pushRow("run-1");
    });
    sync.startCacheSync();
    await settle();
    // RPC quiet does not finish the pass's cache publication. Join the actual
    // pass without starting a corrective read or waiting for a desired value.
    await passesSettled(sync, "dev-1");

    expect(await agentsOf("run-1")).toEqual(["ag-1", "ag-2"]);
  });

  it("paints the row a push wrote while the lists were out, not the board's older copy", async () => {
    const wire = subscribingBridge();
    await greet();
    board = [withAgents("ag-1")];
    const answerProjects = wire.hold("project.list");
    const rail = await watchFeed();
    try {
      sync.startCacheSync();
      await settle();
      board = [withAgents("ag-1", "ag-2")];
      wire.pushRow("run-1");
      await settle();
      answerProjects();
      await settle();

      await vi.waitFor(() => expect(rail.agentsOf("run-1")).toEqual(["ag-1", "ag-2"]));
    } finally {
      rail.stop();
    }
  });

  it("paints the entity a push put back after taking it away while the lists were out", async () => {
    const wire = subscribingBridge();
    await greet();
    board = [withAgents("ag-1")];
    const answerProjects = wire.hold("project.list");
    const rail = await watchFeed();
    try {
      sync.startCacheSync();
      await settle();
      await flush([{ entity_id: "board", state: { revision: 1, removed: ["run-1"] } }]);
      board = [withAgents("ag-2")];
      wire.pushRow("run-1");
      await settle();
      answerProjects();
      await settle();

      expect(await agentsOf("run-1")).toEqual(["ag-2"]);
      await vi.waitFor(() => expect(rail.agentsOf("run-1")).toEqual(["ag-2"]));
    } finally {
      rail.stop();
    }
  });

  it("writes nothing back under a workspace a push took away while the pass was reading it", async () => {
    const address = { deviceId: "dev-1", entityId: "run-1" };
    const wire = subscribingBridge();
    await greet();
    board = [branchItem()];
    const answerStatus = wire.hold("git.status");
    sync.startCacheSync();
    try {
      await called(bridge.call, () => calls("git.status").length > 0);
      expect(await cache.cachedAddresses(address)).not.toEqual([]);
      expect(changeEvents.dispatchChangeEvent({ type: "changes", subscription_id: "s-inbox",
        items: [{ entity_id: "board", state: { revision: 1, removed: ["run-1"] } }],
      }, address.deviceId)).toBe(true);
      await announced((heard) => cache.subscribeCache(address, heard),
        async () => (await cache.cachedAddresses(address)).length === 0);
    } finally {
      answerStatus();
    }
    await passesSettled(sync, address.deviceId);

    expect(await cache.cachedAddresses(address)).toEqual([]);
    expect(calls("fs.tree")).toHaveLength(0);
  });

  it("writes nothing back under a workspace a push took away while a pushed change was being read", async () => {
    const address = { deviceId: "dev-1", entityId: "run-1" };
    const wire = subscribingBridge();
    wire.answering("fs.read", (params) => ({ path: params.path, size: 3, content_b64: "bmV3" }));
    await greet();
    board = [branchItem()];
    sync.startCacheSync();
    // Finish the startup recovery, including any pass asked for by late
    // subscription coverage, before adding the file the push will read.
    await recoverySettled(address.deviceId);
    expect(calls("fs.read"), "startup recovery has no held file to read").toHaveLength(0);
    await cache.writeCached({ ...address, kind: "file", sub: "src/a.js" }, { file: { path: "src/a.js" }, openedAt: 1 });

    const answerFile = wire.hold("fs.read");
    try {
      expect(changeEvents.dispatchChangeEvent({ type: "changes", subscription_id: "s-background",
        items: [{ entity_id: "run-1", files: { paths: ["src/a.js"] } }],
      }, address.deviceId)).toBe(true);
      await called(bridge.call, () => calls("fs.read").length > 0);
      expect(calls("fs.read")).toHaveLength(1);
      expect(changeEvents.dispatchChangeEvent({ type: "changes", subscription_id: "s-inbox",
        items: [{ entity_id: "board", state: { revision: 1, removed: ["run-1"] } }],
      }, address.deviceId)).toBe(true);
      await announced((heard) => cache.subscribeCache(address, heard),
        async () => (await cache.cachedAddresses(address)).length === 0);
      expect(calls("fs.read")).toHaveLength(1);
    } finally {
      answerFile();
    }
    await pushWorkSettled(address.deviceId);
    expect(calls("fs.read")).toHaveLength(1);
    expect(await cache.cachedAddresses(address)).toEqual([]);
  });

  const pushWorkSettled = (deviceId = "dev-1") => vi.waitFor(() => expect(sync.pushWorkInFlight(deviceId)).toEqual({
    running: 0, pending: 0, backgroundRunning: 0, backgroundPending: 0,
  }), { timeout: 10_000 });

  const cacheBodies = async (count = 5) => {
    const { cacheFileBody } = await import("../src/core/cacheLifetime.js");
    for (let index = 0; index < count; index += 1) {
      const path = `src/${index}.js`;
      await cacheFileBody({ deviceId: "dev-1", entityId: "run-1", path,
        file: { path, size: 3, content_b64: "b2xk" }, openedAt: index + 1 });
    }
  };

  it.each(["refreshFeed", "visibility"])("refreshes five bodies once per recovery, not on ordinary %s passes", async (trigger) => {
    const wire = subscribingBridge();
    wire.answering("fs.read", ({ path }) => ({ path, size: 3, content_b64: "bmV3" }));
    await greet();
    await cacheSomething();
    await cacheBodies();
    board = [branchItem()];
    const { refreshFeed } = await import("../src/core/taskFeed.js");
    const visible = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    try {
      sync.startCacheSync();
      await recoverySettled();
      const counts = [calls("fs.read").length];
      for (let pass = 0; pass < 3; pass += 1) {
        if (trigger === "refreshFeed") await refreshFeed("dev-1");
        else document.dispatchEvent(new Event("visibilitychange"));
        await passesSettled(sync, "dev-1");
        counts.push(calls("fs.read").length);
      }
      expect(calls("board.list")).toHaveLength(4);
      expect(counts).toEqual([5, 5, 5, 5]);

      sync.startCacheSync();
      await recoverySettled();
      expect(calls("fs.read")).toHaveLength(10);
      await refreshFeed("dev-1");
      expect(calls("fs.read")).toHaveLength(10);

      // Reconnect and restoration of the same session each start recovery.
      const device = registerDevice("dev-1");
      await greet();
      stateListeners.forEach((listener) => listener());
      await recoverySettled();
      expect(calls("fs.read")).toHaveLength(15);
      await refreshFeed("dev-1");
      expect(calls("fs.read")).toHaveLength(15);
      expect(await sync.syncRestoredDevice("dev-1", device.session)).toBe(true);
      expect(calls("fs.read")).toHaveLength(20);
      await refreshFeed("dev-1");
      expect(calls("fs.read")).toHaveLength(20);
    } finally {
      visible.mockRestore();
    }
  });

  it("finishes failed file recovery on the next pass, then leaves ordinary passes quiet", async () => {
    const wire = subscribingBridge();
    let fail = true;
    wire.answering("fs.read", ({ path }) => {
      if (fail && path === "src/0.js") throw new Error("offline");
      return { path, size: 3, content_b64: "bmV3" };
    });
    await greet();
    await cacheSomething();
    await cacheBodies(2);
    board = [branchItem()];
    sync.startCacheSync();
    await recoverySettled();
    expect((await read("run-1", "file", "src/0.js")).value.file.content_b64).toBe("b2xk");
    fail = false;
    await sync.syncDevice("dev-1");
    expect((await read("run-1", "file", "src/0.js")).value.file.content_b64).toBe("bmV3");
    await sync.syncDevice("dev-1");
    expect(calls("fs.read").map(([, params]) => params.path)).toEqual(["src/0.js", "src/1.js", "src/0.js"]);
  });

  it.each([
    ["legacy missing file", () => Object.assign(new Error("No such file or directory (os error 2)"), { code: "internal_error" })],
    ["not_found refusal", () => Object.assign(new Error("file was deleted"), { code: "not_found" })],
  ])("settles a %s without re-reading healthy bodies on ordinary passes", async (_label, refusal) => {
    const wire = subscribingBridge();
    let missing = true;
    wire.answering("fs.read", ({ path }) => {
      if (missing && path === "src/0.js") throw refusal();
      return { path, size: 3, content_b64: "bmV3" };
    });
    await greet();
    await cacheSomething();
    await cacheBodies(2);
    board = [branchItem()];
    sync.startCacheSync();
    await recoverySettled();
    const { refreshFeed } = await import("../src/core/taskFeed.js");
    const counts = [calls("fs.read").length];
    for (let pass = 0; pass < 3; pass += 1) {
      await refreshFeed("dev-1");
      counts.push(calls("fs.read").length);
    }
    expect(counts).toEqual([2, 2, 2, 2]);
    expect((await read("run-1", "file", "src/1.js")).value.file.content_b64).toBe("bmV3");
    expect((await read("run-1", "file", "src/0.js")).value.file.content_b64).toBe("b2xk");

    sync.startCacheSync();
    await recoverySettled();
    await refreshFeed("dev-1");
    expect(calls("fs.read")).toHaveLength(4);
    missing = false;
    await flush([{ entity_id: "run-1", files: { paths: ["src/0.js"] } }], "s-background");
    expect((await read("run-1", "file", "src/0.js")).value.file.content_b64).toBe("bmV3");
    await refreshFeed("dev-1");
    expect(calls("fs.read")).toHaveLength(5);
  });

  it("bounds unknown file failures per path and renews their retry budget on push and hand-back", async () => {
    const wire = subscribingBridge();
    let fail = true;
    wire.answering("fs.read", ({ path }) => {
      if (fail && path === "src/0.js") throw new Error("offline");
      return { path, size: 3, content_b64: "bmV3" };
    });
    await greet();
    await cacheSomething();
    await cacheBodies(2);
    board = [branchItem()];
    sync.startCacheSync();
    await recoverySettled();
    const { refreshFeed } = await import("../src/core/taskFeed.js");
    const counts = [calls("fs.read").length];
    for (let pass = 0; pass < 3; pass += 1) {
      await refreshFeed("dev-1");
      counts.push(calls("fs.read").length);
    }
    expect(counts).toEqual([2, 3, 3, 3]);
    expect(calls("fs.read").filter(([, params]) => params.path === "src/1.js")).toHaveLength(1);

    // A push renews this path's debt, including the retry if its read fails.
    expect(changeEvents.dispatchChangeEvent({ type: "changes", subscription_id: "s-background",
      items: [{ entity_id: "run-1", files: { paths: ["src/0.js"] } }],
    }, "dev-1")).toBe(true);
    await called(bridge.call, () => calls("fs.read").length >= 4);
    await pushWorkSettled();
    expect(calls("fs.read")).toHaveLength(4);
    fail = false;
    await refreshFeed("dev-1");
    expect((await read("run-1", "file", "src/0.js")).value.file.content_b64).toBe("bmV3");
    await refreshFeed("dev-1");
    expect(calls("fs.read")).toHaveLength(5);

    fail = true;
    sync.startCacheSync();
    await recoverySettled();
    expect(calls("fs.read")).toHaveLength(7);
    await refreshFeed("dev-1");
    await refreshFeed("dev-1");
    expect(calls("fs.read")).toHaveLength(8);
  });

  it.each(["during", "after"])("keeps a failed push's debt when it lands %s the pass's body read", async (stage) => {
    const wire = subscribingBridge();
    let fail = false;
    wire.answering("fs.read", ({ path }) => {
      if (fail) throw new Error("offline");
      return { path, size: 3, content_b64: "bWlk" };
    });
    await greet();
    await cacheSomething();
    await cacheBodies(1);
    board = [branchItem()];
    let first = true;
    const release = stage === "during" ? wire.hold("fs.read", () => {
      const hold = first;
      first = false;
      return hold;
    }) : wire.hold("run.diff");
    sync.startCacheSync();
    await settle();
    expect(calls("fs.read")).toHaveLength(1);

    fail = true;
    await flush([{ entity_id: "run-1", files: { paths: ["src/0.js"] } }], "s-background");
    expect(calls("fs.read")).toHaveLength(2);
    release();
    await settle();
    // The old answer/completion must not pay the newer push's recovery debt.
    expect((await read("run-1", "file", "src/0.js")).value.file.content_b64)
      .toBe(stage === "during" ? "b2xk" : "bWlk");
    wire.answering("fs.read", ({ path }) => ({ path, size: 3, content_b64: "bmV3" }));
    await sync.syncDevice("dev-1");
    expect((await read("run-1", "file", "src/0.js")).value.file.content_b64).toBe("bmV3");
    await sync.syncDevice("dev-1");
    expect(calls("fs.read")).toHaveLength(3);
  });

  it("does not reopen a settled path when its superseded push reader finishes", async () => {
    const wire = subscribingBridge();
    wire.answering("fs.read", ({ path }) => ({ path, size: 3, content_b64: "bWlk" }));
    await greet();
    await cacheSomething();
    await cacheBodies(2);
    board = [branchItem()];
    sync.startCacheSync();
    await settle();
    let first = true;
    const release = wire.hold("fs.read", () => {
      const hold = first;
      first = false;
      return hold;
    });
    await flush([{ entity_id: "run-1", files: { paths: ["src/0.js"] } }], "s-background");
    wire.answering("fs.read", ({ path }) => ({ path, size: 3, content_b64: "bmV3" }));
    await sync.syncDevice("dev-1");
    release();
    await settle();
    expect(calls("fs.read")).toHaveLength(4);
    expect((await read("run-1", "file", "src/0.js")).value.file.content_b64).toBe("bmV3");

    // Reopen a different path: the settled one must still be skipped.
    wire.answering("fs.read", () => { throw new Error("offline"); });
    await flush([{ entity_id: "run-1", files: { paths: ["src/1.js"] } }], "s-background");
    wire.answering("fs.read", ({ path }) => ({ path, size: 3, content_b64: "bmV3" }));
    await sync.syncDevice("dev-1");
    expect(calls("fs.read").slice(4).map(([, params]) => params.path)).toEqual(["src/1.js", "src/1.js"]);
  });

  it.each([false, true])("recovers bodies when background coverage lands after their baseline (pass still pending: %s)", async (pending) => {
    const wire = subscribingBridge();
    let body = "b2xk";
    wire.answering("fs.read", ({ path }) => ({ path, size: 3, content_b64: body }));
    await greet();
    await cacheBodies(1); // No feed: cold content reads before subscriptions settle.
    board = [branchItem()];
    const answerSubscribe = wire.hold("changes.subscribe", ({ subscription_id }) => subscription_id === "s-background");
    const answerDiff = pending ? wire.hold("run.diff") : () => {};
    sync.startCacheSync();
    await called(bridge.call, () => calls("fs.read").length > 0);
    if (pending) await called(bridge.call, () => calls("run.diff").length > 0);
    else await passesSettled(sync, "dev-1");
    expect(calls("fs.read")).toHaveLength(1);
    body = "bmV3";
    answerSubscribe();
    await settle();
    answerDiff();
    await passesSettled(sync, "dev-1");
    expect((await read("run-1", "file", "src/0.js")).value.file.content_b64).toBe("bmV3");
    const recovered = calls("fs.read").length;
    await sync.syncDevice("dev-1");
    expect(calls("fs.read")).toHaveLength(recovered);
  });

  it.each(["cold", "warm"])("recovers a %s baseline when background coverage lands while the next pass waits", async (baseline) => {
    const wire = subscribingBridge();
    let body = "b2xk";
    wire.answering("fs.read", ({ path }) => ({ path, size: 3, content_b64: body }));
    await greet();
    if (baseline === "warm") await cacheSomething();
    await cacheBodies(1);
    board = [branchItem()];
    const answerSubscribe = wire.hold("changes.subscribe", ({ subscription_id }) => subscription_id === "s-background");
    if (baseline === "warm") {
      await startWithExpiredSubscriptionWait(() => expect(calls("fs.read")).toHaveLength(0));
    } else {
      sync.startCacheSync();
      await called(bridge.call, () => calls("fs.read").length > 0);
    }
    await passesSettled(sync, "dev-1");
    expect(calls("fs.read")).toHaveLength(1);
    expect((await read("run-1", "file", "src/0.js")).value.file.content_b64).toBe("b2xk");

    body = "bmV3";
    const waiting = sync.syncDevice("dev-1");
    await settle();
    expect(calls("board.list")).toHaveLength(1); // Waiting for coverage, before its reads.
    answerSubscribe();
    expect(await waiting).toBe(true);
    expect(await sync.syncDevice("dev-1")).toBe(true);

    expect(calls("board.list")).toHaveLength(3);
    expect((await read("run-1", "file", "src/0.js")).value.file.content_b64).toBe("bmV3");
    expect(calls("fs.read")).toHaveLength(2); // Third, ordinary pass adds no body read.
  }, 40_000);

  it.each([false, true])("recovers a pushed file read for a live entity across hand-back (replacement answers early: %s)", async (answersEarly) => {
    const wire = subscribingBridge();
    wire.answering("fs.read", (params) => ({ path: params.path, size: 3, content_b64: "bmV3" }));
    await greet();
    board = [branchItem()];
    sync.startCacheSync();
    // #495: finish baseline recovery before adding the file whose push this test holds.
    await passesSettled(sync, "dev-1");
    const address = { deviceId: "dev-1", entityId: "run-1", kind: "file", sub: "src/a.js" };
    await cache.writeCached(address, { file: { path: "src/a.js", size: 3, content_b64: "b2xk" }, openedAt: 1 });

    let heldFirst = false;
    const answerFile = wire.hold("fs.read", () => {
      if (answersEarly && heldFirst) return false;
      heldFirst = true;
      return true;
    });
    await flush([{ entity_id: "run-1", files: { paths: ["src/a.js"] } }], "s-background");
    expect(calls("fs.read")).toHaveLength(1);
    // Same device, session and live entity. The old answer must land or have
    // a replacement reader; cancelling it alone strands the cached body.
    // The replacement read and its write take as long as they take: wait for
    // the new pass to ask for the file, then for the body itself, not for the
    // wire to go quiet. Unless it answers early, the replacement is held too,
    // so both reads are out when the old answer is let go.
    const renewed = () => announced((heard) => cache.subscribeCache(address, heard),
      async () => (await cache.readCached(address))?.value.file.content_b64 === "bmV3");
    sync.startCacheSync();
    await called(bridge.call, () => calls("fs.read").length >= 2);
    expect(calls("board.list")).toHaveLength(2);
    expect(calls("fs.read")).toHaveLength(2);
    if (answersEarly) await renewed();
    answerFile();
    await renewed();

    expect((await cache.readCached(address)).value).toEqual({
      file: { path: "src/a.js", size: 3, content_b64: "bmV3" }, openedAt: 1,
    });
  });

  it.each(["src/a.js", "src/b.js"])("keeps a newer pushed body when a pass is reading %s", async (pushedPath) => {
    const wire = subscribingBridge();
    await greet();
    board = [branchItem()];
    sync.startCacheSync();
    await settle();
    const address = (path) => ({ deviceId: "dev-1", entityId: "run-1", kind: "file", sub: path });
    for (const path of ["src/a.js", "src/b.js"]) {
      await cache.writeCached(address(path), { file: { path, size: 3, content_b64: "b2xk" }, openedAt: 1 });
    }
    let answerOld;
    const old = new Promise((resolve) => { answerOld = resolve; });
    let first = true;
    wire.answering("fs.read", ({ path }) => {
      if (first) {
        first = false;
        return old;
      }
      return { path, size: 3, content_b64: "bmV3" };
    });

    const pass = sync.syncRestoredDevice("dev-1", contexts.get("dev-1").session);
    await settle();
    expect(calls("fs.read")).toHaveLength(1);
    await flush([{ entity_id: "run-1", files: { paths: [pushedPath] } }], "s-background");
    expect((await cache.readCached(address(pushedPath))).value.file.content_b64).toBe("bmV3");
    answerOld({ path: "src/a.js", size: 3, content_b64: "bWlk" });
    expect(await pass).toBe(true);

    // Same-path push wins; a different path must not cancel A's refresh.
    expect((await cache.readCached(address("src/a.js"))).value.file.content_b64)
      .toBe(pushedPath === "src/a.js" ? "bmV3" : "bWlk");
    expect((await cache.readCached(address("src/b.js"))).value.file.content_b64).toBe("bmV3");
  });

  it("writes nothing back from a push read the sync layer stood down under", async () => {
    const wire = subscribingBridge();
    wire.answering("fs.read", (params) => ({ path: params.path, size: 3, content_b64: "bmV3" }));
    await greet();
    board = [branchItem()];
    const fixture = beginPushFixture(wire);
    try {
      await fixture.ready;
      fixture.assertCurrent();
      await cache.writeCached({ deviceId: "dev-1", entityId: "run-1", kind: "file", sub: "src/a.js" }, { file: { path: "src/a.js" }, openedAt: 1 });
      // A coverage change during the transaction invalidates setup even when
      // the original seed has already committed; it is never silently retried.
      fixture.assertCurrent();

      const answerFile = wire.hold("fs.read");
      fixture.assertCurrent();
      await flush([{ entity_id: "run-1", files: { paths: ["src/a.js"] } }], "s-background");
      fixture.assertCurrent();
      expect(calls("fs.read")).toHaveLength(1);
      await flush([{ entity_id: "board", state: { revision: 1, removed: ["run-1"] } }]);
      expect(await cache.cachedAddresses({ deviceId: "dev-1", entityId: "run-1" })).toEqual([]);
      // Hand-back: the same device and session, a fresh sync layer.
      board = [];
      sync.startCacheSync();
      await settle();
      answerFile();
      await settle();

      expect(await cache.cachedAddresses({ deviceId: "dev-1", entityId: "run-1" })).toEqual([]);
      expect(calls("fs.read")).toHaveLength(1);
    } finally { fixture.dispose(); }
  });

  it("does not let the project list it read overwrite one a board item carried since", async () => {
    const wire = subscribingBridge();
    await greet();
    board = [branchItem()];
    wire.during("workspace.list", () => {
      changeEvents.dispatchChangeEvent({
        type: "changes",
        subscription_id: "s-inbox",
        items: [{ entity_id: "board", state: { revision: 3, projects: [{ project_id: "p2", name: "relaydb" }] } }],
      }, "dev-1");
    });
    sync.startCacheSync();
    await settle();

    await announced((heard) => cache.subscribeCache({ deviceId: "dev-1", entityId: "", kind: "projects" }, heard), async () =>
      (await read("", "projects"))?.value?.[0]?.id === "p2");
    expect((await read("", "projects")).value.map((project) => project.id)).toEqual(["p2"]);
  });

  it("keeps a workspace a push added after the board was read", async () => {
    const wire = subscribingBridge();
    await greet();
    board = [branchItem()];
    wire.during("git.status", () => {
      board = [branchItem(), branchItem({ run_id: "run-2", branch: "build/signup", worktree_id: "wt-2" })];
      wire.pushRow("run-2");
    });
    sync.startCacheSync();
    await settle();

    await announced((heard) => cache.subscribeCache({ deviceId: "dev-1", entityId: "run-2", kind: "row" }, heard), async () =>
      (await read("run-2", "row"))?.value?.branch === "build/signup");
    expect((await read("run-2", "row"))?.value.branch).toBe("build/signup");
  });
});

it.each(["cold", "warm", "held opening", "remounted"])("repairs a quiet %s chat after the first subscription ACK", async (temperature) => {
  lazyReads = true;
  const deviceId = "dev-1";
  const identity = { deviceId, entityId: "run-1", agentId: "agent-1", conversationId: "conversation-1" };
  const address = { deviceId, entityId: identity.entityId, kind: "thread", sub: identity.conversationId };
  const message = (sequence) => ({ type: "message", data: { sequence, role: "agent", body: String(sequence) } });
  const ack = Promise.withResolvers();
  const subscribed = Promise.withResolvers();
  const transcript = [message(1)];
  const openingSnapshot = Promise.withResolvers();
  const sendOpeningReply = Promise.withResolvers();
  const repairStarted = Promise.withResolvers();
  const sendRepairReply = Promise.withResolvers();
  bridge.call = vi.fn(async (method, params) => {
    if (method === "session.hello") return {
      api_version: "3.24.0", push_events: true, capabilities: ["changes.subscriptions", "threads.leanActivity"],
    };
    if (method === "changes.subscribe" && params.subscription_id === "s-thread") {
      subscribed.resolve();
      await ack.promise;
      return {};
    }
    if (method === "thread.page") {
      const snapshot = {
        items: transcript.filter((item) => item.data.sequence > (params.after_sequence || 0)),
        has_more: false, thread_last_sequence: transcript.length,
      };
      if (snapshot.thread_last_sequence === 1) {
        openingSnapshot.resolve();
        if (temperature === "held opening") await sendOpeningReply.promise;
      } else if (temperature === "held opening") {
        repairStarted.resolve();
        await sendRepairReply.promise;
      }
      return snapshot;
    }
    return answer(method, params);
  });
  await changeEvents.greetBridge(bridge.call, { deviceId, beforeRefresh() {} });
  await boot();
  const { registerSyncThread } = await import("../src/core/syncVisibleScopes.js");
  const { syncThreadWindow } = await import("../src/core/threadSync.js");
  let stop = registerSyncThread(() => identity);
  try {
    await subscribed.promise;
    if (temperature === "warm") await cache.writeCached(address, { items: [...transcript], deliveredSequence: 1 });
    const opening = () => syncThreadWindow({ ...identity, call: bridge.call, session: contexts.get(deviceId).session });
    const first = opening();
    await openingSnapshot.promise;
    if (temperature !== "held opening") {
      await first;
      expect((await cache.readCached(address)).value.items).toEqual([message(1)]);
    }
    if (temperature === "remounted") {
      stop();
      stop = registerSyncThread(() => identity);
      await Promise.resolve();
    }
    transcript.push(message(2));
    ack.resolve();
    await changeEvents.subscriptionsSettled();
    if (temperature === "held opening") {
      // A read requested during the ACK repair joins that snapshot, while
      // the opening reply dispatched before the ACK is still outstanding.
      await repairStarted.promise;
      const requests = await import("../src/core/readRequests.js");
      const coordinated = vi.spyOn(requests, "coordinatedRead");
      try {
        const concurrent = opening();
        await vi.waitFor(() => expect(coordinated).toHaveBeenCalled());
        sendRepairReply.resolve();
        await concurrent;
      } finally {
        coordinated.mockRestore();
      }
    }
    await vi.waitFor(async () => expect((await cache.readCached(address)).value.items).toEqual(transcript));
    expect(calls("thread.page").map(([, params]) => params.after_sequence)).toEqual([
      temperature === "warm" ? 1 : undefined, temperature === "held opening" ? undefined : 1,
    ]);
    if (temperature === "held opening") {
      const pushed = { ...message(2), data: { ...message(2).data, body: "updated by push", updated_sequence: 3 } };
      await flush([{ entity_id: identity.entityId, thread: [{
        agent_id: identity.agentId, conversation_id: identity.conversationId,
        since_sequence: 2, last_sequence: 3, items: [pushed],
      }] }], "s-thread");
      sendOpeningReply.resolve();
      await first;
      expect((await cache.readCached(address)).value).toMatchObject({
        items: [message(1), pushed], deliveredSequence: 3,
      });
      expect(calls("thread.page")).toHaveLength(2);
    }
  } finally {
    ack.resolve();
    sendOpeningReply.resolve();
    sendRepairReply.resolve();
    stop();
  }
});
