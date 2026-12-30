// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { passesSettled } from "./waits.js";

const fake = vi.hoisted(() => ({ lazy: true, context: null, watchers: [], route: { name: "inbox" } }));
vi.mock("../src/appState.js", () => ({ App: { devices: [{ id: "lazy-device" }], get route() { return fake.route; } } }));
vi.mock("../src/app.js", async () => ({ App: (await import("../src/appState.js")).App }));
vi.mock("../src/core/scopedSyncRuntime.js", async (original) => ({
  ...await original(), lazyViewReadsEnabled: () => fake.lazy,
}));
vi.mock("../src/core/deviceContexts.js", () => ({
  contextFor: () => fake.context, liveContexts: () => [fake.context],
  whenGreeted: async (_context, dispatch) => ({ sent: dispatch(() => true), stands: () => true }),
  onDeviceStateChanged: () => () => {},
}));
vi.mock("../src/core/changeEvents.js", () => ({
  bridgeCapabilities: () => ({ changes: { subscriptions: true, kinds: ["state", "thread", "git", "files", "terminals", "tasks"] } }),
  subscriptionsSettledFor: async () => {}, onSubscriptionHeld: () => () => {},
  onBridgeGreeted: () => () => {},
  watchChanges: (registration) => {
    const held = { ...registration, disposed: false };
    fake.watchers.push(held);
    return { dispose: () => { held.disposed = true; } };
  },
}));
let sync;
const row = { run_id: "lazy-run", kind: "branch", state: "building", project_id: "lazy-project",
  agents: [{ id: "lazy-agent", conversation_id: "lazy-conversation" }] };
beforeEach(async () => {
  vi.resetModules(); fake.lazy = true; fake.watchers = []; fake.route = { name: "inbox" };
  globalThis.indexedDB = new IDBFactory(); globalThis.IDBKeyRange = IDBKeyRange;
  delete navigator.locks;
  const answers = {
    "board.list": { items: [row] }, "project.list": { projects: [] }, "workspace.list": { workspaces: [] },
    "thread.page": { items: [], has_more: false }, "git.status": { files: [] }, "fs.tree": { entries: [] },
    "term.list": { terminals: [] }, "git.log": { commits: [] }, "git.unpushed": { commits: [] },
  };
  fake.context = { deviceId: "lazy-device", adapter: {}, session: {}, greeted: Promise.resolve(), active: () => true,
    rpc: vi.fn(async (method) => answers[method] || {}) };
  fake.context.cacheScope = { deviceId: "lazy-device", active: () => true };
  sync = await import("../src/core/cacheSync.js");
});
afterEach(async () => { sync?.stopCacheSync(); await passesSettled(sync, "lazy-device"); });

it("removes all-scope body subscriptions and unopened push repairs, then restores legacy behavior on downgrade", async () => {
  sync.startCacheSync(); await passesSettled(sync, "lazy-device");
  const calls = () => fake.context.rpc.mock.calls.map(([method]) => method);
  expect(calls().filter((method) => /^(thread\.|git\.|fs\.)/.test(method))).toEqual([]);
  const allKinds = fake.watchers.filter((held) => !held.disposed && held.scope === "all").flatMap((held) => held.kinds);
  expect(allKinds).not.toContain("thread"); expect(allKinds).not.toContain("git"); expect(allKinds).not.toContain("files");
  fake.context.rpc.mockClear();
  await fake.watchers.find((held) => held.id === "s-inbox" && !held.disposed).onChanges([{ entity_id: "lazy-run", thread: [{ agent_id: "lazy-agent", conversation_id: "lazy-conversation", last_sequence: 10 }],
    git: { log: { commits: [{ hash: "synthetic-commit", ahead_of_base: true }] } }, files: { paths: ["src/a.js"] } }]);
  expect(calls().filter((method) => /^(thread\.|git\.|fs\.)/.test(method))).toEqual([]);
  fake.lazy = false;
  await sync.syncDevice("lazy-device");
  expect(calls()).toContain("thread.page"); expect(calls()).toContain("git.status");
  expect(fake.watchers.filter((held) => !held.disposed && held.scope === "all").flatMap((held) => held.kinds)).toContain("thread");
});

it("reads the mounted thread when its live coverage lands and fences a retired mount", async () => {
  const { registerSyncThread } = await import("../src/core/syncVisibleScopes.js");
  sync.startCacheSync();
  await passesSettled(sync, "lazy-device");
  const stop = registerSyncThread(() => ({
    deviceId: "lazy-device", entityId: "lazy-run", agentId: "lazy-agent", conversationId: "lazy-conversation",
  }));
  try {
    sync.routeChanged();
    const watcher = fake.watchers.find((held) => held.id === "s-thread" && !held.disposed);
    fake.context.rpc.mockClear();
    await watcher.catchUp();
    expect(fake.context.rpc).toHaveBeenCalledWith("thread.page", expect.objectContaining({
      entity_id: "lazy-run", agent_id: "lazy-agent",
    }), expect.anything());
    stop();
    fake.context.rpc.mockClear();
    await watcher.catchUp();
    expect(fake.context.rpc).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it("repairs the conversation selected at ACK and retires the repair on reconnect", async () => {
  const { registerSyncThread } = await import("../src/core/syncVisibleScopes.js");
  const { readCached } = await import("../src/core/localCache.js");
  const selected = { deviceId: "lazy-device", entityId: "lazy-run", agentId: "agent-a", conversationId: "conversation-a" };
  let opening = 0;
  const stop = registerSyncThread(() => ({ ...selected }), () => true, () => opening);
  const page = (body, threadId, sequence) => ({
    thread_id: threadId, thread_last_sequence: sequence,
    items: [{ type: "message", data: { role: "agent", sequence, body } }],
  });
  const sent = Promise.withResolvers();
  const oldReply = Promise.withResolvers();
  const oldContext = fake.context;
  const replies = (rpc, reply) => {
    const defaultReply = rpc.getMockImplementation();
    rpc.mockImplementation((method, params) => method === "thread.page" ? reply(params) : defaultReply(method, params));
  };
  try {
    sync.startCacheSync();
    await passesSettled(sync, "lazy-device");
    const watcher = fake.watchers.find((held) => held.id === "s-thread" && !held.disposed);
    expect(watcher.catchUpOnHold).toBe(true);
    selected.agentId = "agent-b";
    selected.conversationId = "conversation-b";
    opening += 1;
    replies(oldContext.rpc, (params) => {
      sent.resolve(params.agent_id);
      return oldReply.promise;
    });
    const oldRepair = watcher.catchUp();
    expect(await sent.promise).toBe("agent-b");
    const previousRpc = oldContext.rpc;
    fake.context.session = {};
    fake.context.rpc = vi.fn(previousRpc.getMockImplementation());
    replies(fake.context.rpc, async () => page("from the replacement session", "generation-b", 1));
    await watcher.catchUp();
    oldReply.resolve(page("from the retired session", "generation-b", 2));
    await oldRepair;
    const target = { deviceId: selected.deviceId, entityId: selected.entityId, kind: "thread", sub: selected.conversationId };
    expect((await readCached(target)).value).toMatchObject({ items: page("from the replacement session", "generation-b", 1).items, deliveredSequence: 1 });
    expect(previousRpc.mock.calls.filter(([method]) => method === "thread.page").map(([, params]) => params.agent_id))
      .toEqual(["agent-a", "agent-b"]);
    expect(fake.context.rpc.mock.calls.filter(([method]) => method === "thread.page")).toHaveLength(1);
  } finally {
    oldReply.resolve(null);
    stop();
  }
});

it("reads the mounted conversation on return without waiting for board.list or asking twice", async () => {
  const { registerSyncThread } = await import("../src/core/syncVisibleScopes.js");
  const stop = registerSyncThread(() => ({
    deviceId: "lazy-device", entityId: "lazy-run", agentId: "lazy-agent", conversationId: "lazy-conversation",
  }));
  const board = Promise.withResolvers();
  try {
    sync.startCacheSync();
    await passesSettled(sync, "lazy-device");
    const rpc = fake.context.rpc;
    const reply = rpc.getMockImplementation();
    rpc.mockClear().mockImplementation((method) => method === "board.list" ? board.promise : reply(method));
    const returned = sync.syncDevice("lazy-device", "visibility");
    const pages = () => rpc.mock.calls.filter(([method]) => method === "thread.page");
    await vi.waitFor(() => expect(pages()).toHaveLength(1));
    board.resolve({ items: [row] });
    await returned;
    expect(pages()).toHaveLength(1);
  } finally {
    board.resolve({ items: [row] });
    stop();
  }
});

it("discards a return page after the conversation is unmounted", async () => {
  const { registerSyncThread } = await import("../src/core/syncVisibleScopes.js");
  const { readCached } = await import("../src/core/localCache.js");
  sync.startCacheSync();
  await passesSettled(sync, "lazy-device");
  const stop = registerSyncThread(() => ({
    deviceId: "lazy-device", entityId: "lazy-run", agentId: "lazy-agent", conversationId: "lazy-conversation",
  }));
  const sent = Promise.withResolvers(), page = Promise.withResolvers();
  const reply = fake.context.rpc.getMockImplementation();
  fake.context.rpc.mockImplementation((method) => {
    if (method !== "thread.page") return reply(method);
    sent.resolve();
    return page.promise;
  });
  const returned = sync.syncDevice("lazy-device", "visibility");
  await sent.promise;
  stop();
  page.resolve({ thread_id: "gone", thread_last_sequence: 1,
    items: [{ type: "message", data: { role: "agent", sequence: 1, body: "gone" } }] });
  await returned;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect((await readCached({ deviceId: "lazy-device", entityId: "lazy-run", kind: "thread",
    sub: "lazy-conversation" }))?.value).toBeUndefined();
});

const returns = ["webrtc", "http"].flatMap((transport) =>
  ["connection", "visibility", "restore"].map((reason) => [reason, transport]));

it.each(returns)("starts visible recovery before subscriptions settle on %s over %s, and keeps background behind it", async (reason, transport) => {
  fake.context.session.transport = transport;
  const events = await import("../src/core/changeEvents.js");
  const runtime = await import("../src/core/scopedSyncRuntime.js");
  const { registerSyncThread } = await import("../src/core/syncVisibleScopes.js");
  const { writeCached } = await import("../src/core/localCache.js");
  const deviceId = "lazy-device";
  const coverage = Promise.withResolvers(), scope = Promise.withResolvers(), page = Promise.withResolvers();
  const rpc = fake.context.rpc, answer = rpc.getMockImplementation();
  await writeCached({ deviceId, entityId: "", kind: "feed" }, { items: [row] });
  if (reason !== "connection") {
    sync.startCacheSync();
    await passesSettled(sync, deviceId);
    rpc.mockClear();
  }
  const stop = registerSyncThread(() => ({
    deviceId, entityId: "lazy-run", agentId: "lazy-agent", conversationId: "lazy-conversation",
  }));
  const settle = vi.spyOn(events, "subscriptionsSettledFor").mockReturnValue(coverage.promise);
  const owned = vi.spyOn(runtime, "deviceScopedSyncOwns").mockReturnValue(true);
  const scoped = vi.spyOn(runtime, reason === "visibility" ? "wakeScopedSync" : "captureScopedSync").mockReturnValue(scope.promise);
  rpc.mockImplementation((method) => method === "thread.page" ? page.promise : answer(method));
  const calls = () => rpc.mock.calls.map(([method]) => method);
  try {
    if (reason === "connection") sync.startCacheSync();
    else if (reason === "restore") void sync.syncRestoredDevice(deviceId, fake.context.session);
    else void sync.syncDevice(deviceId, reason);
    await vi.waitFor(() => expect(settle).toHaveBeenCalled());
    expect(calls()).toContain("thread.page");
    expect(scoped).toHaveBeenCalled();
    coverage.resolve();
    scope.resolve([]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls()).not.toContain("board.list");
    page.resolve({ items: [] });
    await passesSettled(sync, deviceId);
    expect(calls()).toContain("board.list");
    expect(calls().filter((method) => method === "thread.page")).toHaveLength(1);
  } finally {
    page.resolve(null); scope.resolve([]); coverage.resolve();
    stop(); settle.mockRestore(); scoped.mockRestore(); owned.mockRestore();
  }
});

it("lets a newly selected chat overtake a stalled pass and an abandoned conversation", async () => {
  const { registerSyncThread, notifyThreadReaders } = await import("../src/core/syncVisibleScopes.js");
  const { deviceId, rpc } = fake.context;
  sync.startCacheSync();
  await passesSettled(sync, deviceId);
  const selected = { deviceId, entityId: "lazy-run", agentId: "one", conversationId: "one" };
  const stop = registerSyncThread(() => ({ ...selected }));
  const first = Promise.withResolvers(), board = Promise.withResolvers();
  const reply = rpc.getMockImplementation();
  rpc.mockClear().mockImplementation((method, params) => {
    if (method === "thread.page" && params.agent_id === "one") return first.promise;
    if (method === "board.list") return board.promise;
    return reply(method, params);
  });
  try {
    void sync.syncDevice(deviceId, "visibility");
    const pages = () => rpc.mock.calls.filter(([name]) => name === "thread.page").map(([, p]) => p.agent_id);
    await vi.waitFor(() => expect(pages()).toEqual(["one"]));
    selected.agentId = selected.conversationId = "two";
    notifyThreadReaders();
    await vi.waitFor(() => expect(pages()).toEqual(["one", "two"]));
    await vi.waitFor(() => expect(rpc.mock.calls.some(([name]) => name === "board.list")).toBe(true));
  } finally {
    stop(); board.resolve({ items: [row] }); first.resolve({ items: [] });
  }
});

it("keeps cold Mark all read transcripts behind the visible pass and uses only two slots", async () => {
  const { deviceId, rpc } = fake.context;
  const board = Promise.withResolvers(), pages = Promise.withResolvers();
  const answer = rpc.getMockImplementation();
  rpc.mockImplementation((method) => {
    if (method === "board.list") return board.promise;
    if (method === "thread.page") return pages.promise;
    return answer(method);
  });
  sync.startCacheSync();
  try {
    await vi.waitFor(() => expect(rpc.mock.calls.some(([name]) => name === "board.list")).toBe(true));
    const jobs = [1, 2, 3].map((id) => sync.warmInboxThread({ deviceId, entityId: "lazy-run", agentId: "cold-" + id }, () => true));
    const calls = () => rpc.mock.calls.filter(([name]) => name === "thread.page");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls()).toHaveLength(0);
    board.resolve({ items: [row] });
    await vi.waitFor(() => expect(calls()).toHaveLength(2));
    pages.resolve({ items: [] });
    await Promise.all(jobs);
    expect(calls()).toHaveLength(3);
  } finally {
    board.resolve({ items: [row] }); pages.resolve(null);
  }
});

it("holds runtime lists behind this greeting's alerts and a task selected during recovery", async () => {
  const { trackVisibleRead } = await import("../src/core/visibleReadPriority.js");
  const { deviceId, rpc } = fake.context;
  const alerts = Promise.withResolvers(), task = Promise.withResolvers(), stale = Promise.withResolvers();
  fake.context.adapter = {};
  trackVisibleRead({}, stale.promise);
  trackVisibleRead(fake.context.adapter, alerts.promise);
  const methods = () => rpc.mock.calls.map(([method]) => method);
  try {
    sync.startCacheSync();
    await vi.waitFor(() => expect(fake.watchers.length).toBeGreaterThan(0));
    expect(methods()).not.toContain("board.list");
    trackVisibleRead(fake.context.adapter, task.promise);
    alerts.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(methods()).not.toContain("board.list");
    task.resolve();
    await vi.waitFor(() => expect(methods()).toContain("board.list"));
  } finally {
    alerts.resolve(); task.resolve(); stale.resolve();
  }
});

it("refreshes the visible chat on return even while an older board read is stalled", async () => {
  const { registerSyncThread } = await import("../src/core/syncVisibleScopes.js");
  const { deviceId, rpc } = fake.context;
  const board = Promise.withResolvers();
  const stop = registerSyncThread(() => ({ deviceId, entityId: "lazy-run", agentId: "lazy-agent", conversationId: "lazy-conversation" }));
  const reply = rpc.getMockImplementation();
  rpc.mockImplementation((method, params) => method === "board.list" ? board.promise : reply(method, params));
  try {
    sync.startCacheSync();
    await vi.waitFor(() => expect(rpc.mock.calls.some(([name]) => name === "board.list")).toBe(true));
    rpc.mockClear();
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(rpc.mock.calls.map(([name]) => name)).toContain("thread.page"));
  } finally { stop(); board.resolve({ items: [row] }); }
});

it("requeues an interrupted Inbox warm-up after the pass without retrying retired rows", async () => {
  const { deviceId, rpc } = fake.context;
  const board = Promise.withResolvers(), pending = Promise.withResolvers();
  const answer = rpc.getMockImplementation();
  sync.startCacheSync();
  await passesSettled(sync, deviceId);
  rpc.mockClear().mockImplementation((method) => {
    if (method === "board.list") return board.promise;
    if (method === "thread.page") return pending.promise;
    return answer(method);
  });
  const pages = () => rpc.mock.calls.filter(([method]) => method === "thread.page").map(([, p]) => p.agent_id);
  let removed = false;
  try {
    const jobs = ["keep", "drop", "queued"].map((agentId) => sync.warmInboxThread(
      { deviceId, entityId: "lazy-run", agentId }, () => agentId !== "drop" || !removed));
    await vi.waitFor(() => expect(pages()).toEqual(["keep", "drop"]));
    void sync.syncDevice(deviceId, "visibility");
    await vi.waitFor(() => expect(rpc.mock.calls.some(([method]) => method === "board.list")).toBe(true));
    removed = true;
    pending.resolve({ items: [] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pages()).toHaveLength(2);
    board.resolve({ items: [row] });
    await Promise.all(jobs);
    expect(pages().sort()).toEqual(["drop", "keep", "keep", "queued"]);
  } finally { board.resolve({ items: [row] }); pending.resolve(null); }
});

it("uses the other tab's thread publication on the first click without a signature change", async () => {
  const { cachedReadSources, createInboxMarkAllRead } = await import("../src/core/inboxMarkAllRead.js");
  const { writeCached } = await import("../src/core/localCache.js");
  const { deviceId, rpc } = fake.context;
  const row = { key: "chat:c", deviceId, entityId: "lazy-run", agentId: "a", conversationId: "c", threadId: "t", unreadCount: 2 };
  const io = cachedReadSources();
  const send = vi.fn(async () => true);
  const load = vi.spyOn(io, "loadChat");
  const bulk = createInboxMarkAllRead({ io, senders: { chat: send } });
  bulk.prepare([row]);
  await vi.waitFor(() => expect(load.mock.calls.length).toBeGreaterThanOrEqual(2));
  expect(rpc).not.toHaveBeenCalled();
  const target = { deviceId, entityId: row.entityId, kind: "thread", sub: "c" };
  await writeCached(target, { thread_id: "t", deliveredSequence: 11 });
  await vi.waitFor(() => expect(load.mock.calls.length).toBeGreaterThanOrEqual(3));
  await load.mock.results.at(-1).value;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(await bulk.run([row])).toEqual({ marked: 1, failed: 0, unproven: 0 });
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ through: 11, threadId: "t" }));
  expect(rpc).not.toHaveBeenCalled();
});
