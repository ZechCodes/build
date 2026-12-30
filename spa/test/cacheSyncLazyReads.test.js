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
  fake.context = { deviceId: "lazy-device", session: {}, greeted: Promise.resolve(), active: () => true,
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
    expect(previousRpc.mock.calls.filter(([method]) => method === "thread.page")).toHaveLength(1);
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
