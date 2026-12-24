// The rail's adapters: how each kind of work item is named, and the one read
// the rail still makes — the page above a window the reader has scrolled to the
// top of, written into the record the panel paints from.

import { describe, expect, it, beforeEach, vi } from "vitest";
import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";

let cache, agentRailContext;
let createAgentRailContext, widenCachedThread;

const address = { deviceId: "dev-1", entityId: "run-1", kind: "thread", sub: "agent-2" };
const item = (sequence) => ({ type: "message", data: { sequence, role: "agent", body: `m-${sequence}` } });
const digest = (from, through) => ({
  from_sequence: from,
  through_sequence: through,
  tool_calls: 3,
  rows: 3,
  last_tool_call: null,
});

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  cache = await import("../src/core/localCache.js");
  agentRailContext = await import("../src/core/agentRailContext.js");
  ({ createAgentRailContext, widenCachedThread } = agentRailContext);
});

describe("agent rail context adapters", () => {
  // Nothing here reads a work item the board writes a row for: its agents and
  // its conversation are in the cache, and the rail paints them from there.
  it("offers no read of the work item where the board writes a row", () => {
    const kinds = [
      { kind: "branch", projectId: "p1", branch: "build/chat" },
      { kind: "project", projectId: "p1", entityId: "run-9" },
      { kind: "workspace", projectId: "p1", workspaceId: "ws-1" },
    ];
    for (const context of kinds) {
      expect(createAgentRailContext(context).detail).toBeUndefined();
      expect(createAgentRailContext(context).workItem).toBeUndefined();
    }
  });

  // Except a task, which left the board: nothing pushes one a row and the
  // sync layer's ordered pass never walks one, so `task.get` is the only
  // thing on either side that says who its agents are.
  it("reads a task's own work item, because the board writes it none", async () => {
    const call = vi.fn(async () => ({ task_id: "task-1", agents: [] }));
    const task = createAgentRailContext({ kind: "task", projectId: "p1", taskId: "task-1" });

    expect(await task.workItem(call)).toEqual({ task_id: "task-1", agents: [] });
    expect(call).toHaveBeenCalledWith("task.get", { task_id: "task-1" });
    expect(task.detail).toBeUndefined();
  });

  it("names a branch by the route its row is found under", () => {
    const context = createAgentRailContext({ kind: "branch", deviceId: "dev-2", projectId: "p1", branch: "build/chat" });

    expect(context.key).toBe("branch:p1:build/chat");
    // The row this rail is about is on one machine: the route it looks for
    // carries the device, the way every other route does.
    expect(context.feedRoute()).toEqual({ name: "branch", deviceId: "dev-2", projectId: "p1", branch: "build/chat" });
  });

  it("names a task and a workspace the way their routes do", () => {
    const task = createAgentRailContext({ kind: "task", deviceId: "dev-2", projectId: "p1", taskId: "task-1" });
    expect(task.key).toBe("task:task-1");
    expect(task.feedRoute()).toEqual({ name: "task", deviceId: "dev-2", projectId: "p1", id: "task-1" });

    const workspace = createAgentRailContext({
      kind: "workspace", deviceId: "dev-2", projectId: "p1", workspaceId: "run-1",
    });
    expect(workspace.key).toBe("workspace:run-1");
    // A workspace is named across the account by its machine and its id
    // together: the route this rail looks itself up by carries the machine, the
    // way the branch and task routes beside it do.
    expect(workspace.feedRoute()).toEqual({
      name: "workspace", deviceId: "dev-2", projectId: "p1", workspaceId: "run-1",
    });
  });

  // A project is a conversation owner the way a workspace is: the page mints
  // the owner before it mounts the rail, and the rail reads that owner's row.
  it("carries the entity a project's page was handed", () => {
    const context = createAgentRailContext({
      kind: "project", deviceId: "dev-2", projectId: "p1", entityId: "run-9",
    });

    expect(context.entityId).toBe("run-9");
    expect(context.key).toBe("project:dev-2/p1");
    expect(context.feedRoute()).toEqual({ name: "project", deviceId: "dev-2", projectId: "p1" });
  });

  it("creates conversation ownership only where there is an owner to mint", async () => {
    const call = vi.fn(async () => ({ entity_id: "run-1" }));
    const workspace = createAgentRailContext({ kind: "workspace", projectId: "p1", workspaceId: "workspace-1" });
    const project = createAgentRailContext({ kind: "project", projectId: "p1", entityId: "run-9" });
    const branch = createAgentRailContext({ kind: "branch", projectId: "p1", branch: "build/chat" });
    const task = createAgentRailContext({ kind: "task", projectId: "p1", taskId: "task-1" });

    expect(await workspace.ensureConversation(call)).toEqual({ entity_id: "run-1" });
    expect(await project.ensureConversation(call)).toEqual({ entity_id: "run-1" });
    expect(branch.ensureConversation(call)).toBeNull();
    expect(task.ensureConversation(call)).toBeNull();
    expect(call).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenNthCalledWith(1, "workspace.ensure_conversation", { workspace_id: "workspace-1" });
    expect(call).toHaveBeenNthCalledWith(2, "project.ensure_conversation", { project_id: "p1" });
  });
});

describe("the page above the window", () => {
  const page = { items: [item(1), item(2)], activity_digests: [digest(1, 2)], has_more: false };

  it.each([{ capabilities: [] }, { capabilities: ["threads.leanActivity"] }])("gates older pages by the device's capability: %j", async ({ capabilities }) => {
    const { greetBridge } = await import("../src/core/changeEvents.js");
    await greetBridge(async () => ({ api_version: "3.24.0", capabilities, push_events: false }), { deviceId: address.deviceId });
    const call = vi.fn(async () => page);
    const context = createAgentRailContext({ kind: "branch", deviceId: address.deviceId, projectId: "p1", branch: "b" });
    await context.olderPage(call, { entityId: "run-1", agentId: "agent-2", threadId: "generation-1", beforeSequence: 3, address });
    expect(call).toHaveBeenCalledWith("thread.page", {
      entity_id: "run-1", agent_id: "agent-2", thread_id: "generation-1", before_sequence: 3,
      ...(capabilities.length ? { activity: "newest" } : {}),
    });
  });

  it("asks for the history before the seek and writes it into the record", async () => {
    await cache.writeCached(address, {
      items: [item(3), item(4)],
      deliveredSequence: 4,
      olderItemsRemain: true,
      activityDigests: [digest(3, 4)],
    });
    const call = vi.fn(async () => page);
    const context = createAgentRailContext({ kind: "branch", deviceId: "dev-1", projectId: "p1", branch: "b" });

    const answered = await context.olderPage(call, {
      entityId: "run-1", agentId: "agent-2", beforeSequence: 3, address,
    });

    expect(answered).toBe(page);
    expect(call).toHaveBeenCalledWith("thread.page", {
      entity_id: "run-1", agent_id: "agent-2", before_sequence: 3,
    });
    const record = (await cache.readCached(address)).value;
    expect(record.items.map((held) => held.data.sequence)).toEqual([1, 2, 3, 4]);
    // What the page says about the far end is the answer about the floor this
    // window now has, and it replaces what the last page said.
    expect(record.olderItemsRemain).toBe(false);
    expect(record.activityDigests.map((held) => held.from_sequence)).toEqual([1, 3]);
  });

  it("advances through an older page containing only a dismissed message", async () => {
    const { greetBridge } = await import("../src/core/changeEvents.js");
    const { threadPageFloor } = await import("../src/core/thread.js");
    await greetBridge(async () => ({ api_version: "3.52.0", capabilities: ["threads.dismissFailed"] }), { deviceId: address.deviceId });
    await cache.writeCached(address, { items: [item(3)], deliveredSequence: 3, olderItemsRemain: true, activityDigests: [] });
    const dismissed = { type: "message", data: { sequence: 2, updated_sequence: 4, role: "user", delivery_status: "dismissed" } };
    const call = vi.fn(async () => ({ items: [], dismissed_items: [dismissed], oldest_sequence: 2, has_more: true }));
    const context = createAgentRailContext({ kind: "branch", deviceId: address.deviceId, projectId: "p1", branch: "b" });

    await context.olderPage(call, { entityId: address.entityId, agentId: address.sub, beforeSequence: 3, address });

    expect(call).toHaveBeenCalledExactlyOnceWith("thread.page", expect.objectContaining({ before_sequence: 3, include_dismissals: true }));
    const record = (await cache.readCached(address)).value;
    expect(record.items).toEqual([dismissed, item(3)]);
    expect(record.olderItemsRemain).toBe(true);
    expect(threadPageFloor(record.items, record.activityDigests)).toBe(2);
  });

  // A round trip is long enough for the window to be replaced under it — the
  // reader switched agents, or a fresh window opened on the newest items.
  // Folding the page in then would seat it under a floor it was never below,
  // with everything in between missing and nothing to ask for it again.
  it("drops a page whose window moved while it was in flight", async () => {
    const held = { items: [item(9)], deliveredSequence: 9, olderItemsRemain: true, activityDigests: [] };
    await cache.writeCached(address, held);

    await widenCachedThread(address, page, 3);

    expect((await cache.readCached(address)).value).toEqual(held);
  });

  // On the way to a message far up, a page at a time costs a rewrite of the
  // whole conversation each (#462).
  describe("read several at a time", () => {
    const window = (sequence) => ({ items: [item(sequence)], deliveredSequence: sequence, olderItemsRemain: true, activityDigests: [] });
    /** Two messages a page, down to sequence 1. */
    const history = () => vi.fn(async (_, { before_sequence: before }) => {
      const items = [before - 2, before - 1].filter((sequence) => sequence >= 1).map(item);
      return { items, has_more: before > 3 };
    });
    const read = (call, options) => createAgentRailContext({ kind: "branch", deviceId: "dev-1", projectId: "p1", branch: "b" })
      .olderPage(call, { entityId: "run-1", agentId: "agent-2", address, ...options });
    const held = async () => (await cache.readCached(address)).value;
    const seeks = (call) => call.mock.calls.map(([, params]) => params.before_sequence);

    it("folds them into the record in one write", async () => {
      await cache.writeCached(address, window(20));
      const call = history();
      const writes = vi.spyOn(IDBObjectStore.prototype, "put");

      await read(call, { beforeSequence: 20, pages: 4, enough: () => false });

      expect(seeks(call)).toEqual([20, 18, 16, 14]);
      expect((await held()).items.map(({ data }) => data.sequence)).toEqual([12, 13, 14, 15, 16, 17, 18, 19, 20]);
      expect((await held()).olderItemsRemain).toBe(true);
      expect(writes.mock.calls.filter(([record]) => record.value?.items).length).toBe(1);
      writes.mockRestore();
    });

    it("stops at the page that is enough, and at the start of the conversation", async () => {
      await cache.writeCached(address, window(20));
      const near = history();
      await read(near, { beforeSequence: 20, pages: 9, enough: (floor) => floor <= 17 });
      expect(seeks(near)).toEqual([20, 18]);

      await cache.writeCached(address, window(5));
      const whole = history();
      await read(whole, { beforeSequence: 5, pages: 9, enough: () => false });
      expect(seeks(whole)).toEqual([5, 3]);
      expect((await held()).olderItemsRemain).toBe(false);
    });

    it("does not ask twice from the same place", async () => {
      await cache.writeCached(address, window(20));
      const call = vi.fn(async () => ({ items: [], has_more: true }));
      await read(call, { beforeSequence: 20, pages: 9, enough: () => false });
      expect(call).toHaveBeenCalledTimes(1);
    });

    it("keeps what was read when a later one fails, and says it failed", async () => {
      await cache.writeCached(address, window(20));
      const answer = history();
      const call = vi.fn((method, params) => (params.before_sequence === 16 ? Promise.reject(new Error("gone")) : answer(method, params)));

      await expect(read(call, { beforeSequence: 20, pages: 9, enough: () => false })).rejects.toThrow("gone");

      expect((await held()).items[0].data.sequence).toBe(16);
      expect((await held()).olderItemsRemain).toBe(true);
    });
  });

  it("leaves a record that holds no window at all alone", async () => {
    await widenCachedThread(address, page, 3);
    expect(await cache.readCached(address)).toBeUndefined();
  });
});
