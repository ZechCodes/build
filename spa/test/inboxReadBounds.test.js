// #1666: Mark all read may only report cursors the cache has proven. A count
// or a timestamp from a list never authorises reading a later tail.
import { describe, expect, it, vi } from "vitest";
import { chatBound, createInboxReadBounds, isBulkReadTarget, taskBound } from "../src/core/inboxReadBounds.js";

const chat = (over = {}) => ({ key: "chat:a", kind: "chat", deviceId: "d1", entityId: "run-1", agentId: "a",
  conversationId: "conv-a", threadId: "thread-1", threadGeneration: 4, unreadCount: 2, lastMessageMs: 10, done: false, ...over });
const windowOf = (over = {}) => ({ items: [], deliveredSequence: 41, thread_id: "thread-1", ...over });
const task = (over = {}) => ({ key: "task:t", kind: "task", deviceId: "d1", projectId: "p1", taskId: "t",
  unreadCount: 1, updatedMs: Date.parse("2026-12-15T10:00:00Z"), done: false, ...over });
const detailOf = (over = {}) => ({ task: { id: "t", project_id: "p1", updated_at: "2026-12-15T10:00:00Z" }, timeline: [],
  timeline_read_through: "tc-01B", ...over });
const comment = (id, kind = "agent") => ({ type: "comment", id, task_id: "t", author: { kind }, body: "", refs: [],
  created_at: "2026-12-15T09:00:00Z" });

describe("isBulkReadTarget", () => {
  it("takes unfinished rows with unread only", () => {
    expect(isBulkReadTarget(chat())).toBe(true);
    expect(isBulkReadTarget(chat({ unreadCount: 0 }))).toBe(false);
    expect(isBulkReadTarget(chat({ done: true }))).toBe(false);
    expect(isBulkReadTarget(task({ closed: true }))).toBe(false);
  });
});

describe("chatBound", () => {
  it("reads through the sequence the cached window delivered for the row's own thread", () => {
    expect(chatBound(chat(), windowOf())).toEqual({ kind: "chat", key: "chat:a", deviceId: "d1", entityId: "run-1",
      agentId: "a", threadId: "thread-1", through: 41 });
  });

  it.each([
    ["no cached window", undefined],
    ["a window that delivered nothing", windowOf({ deliveredSequence: 0 })],
    ["a partial catch-up", windowOf({ catchingUpThrough: 99 })],
    ["a window over another thread", windowOf({ thread_id: "thread-0" })],
    ["a window without a thread", windowOf({ thread_id: undefined })],
    ["a window that retired this thread", windowOf({ retired_thread_ids: ["thread-1"] })],
    ["a window of another generation", windowOf({ thread_generation_revision: 3 })],
  ])("proves nothing from %s", (_, held) => {
    expect(chatBound(chat(), held)).toBeNull();
  });

  it("proves nothing for a row that names no thread or place", () => {
    expect(chatBound(chat({ threadId: undefined }), windowOf())).toBeNull();
    expect(chatBound(chat({ entityId: null }), windowOf())).toBeNull();
  });

  it("never derives a cursor from the row's unread count", () => {
    const bound = chatBound(chat({ unreadCount: 9 }), windowOf({ deliveredSequence: 3 }));
    expect(bound.through).toBe(3);
  });
});

describe("taskBound", () => {
  it("reads through the bridge's whole-timeline cursor", () => {
    expect(taskBound(task(), detailOf())).toEqual({ kind: "task", key: "task:t", deviceId: "d1", projectId: "p1",
      taskId: "t", through: "tc-01B" });
  });

  it("uses the newest eligible persisted row of a complete legacy detail", () => {
    const timeline = [comment("tc-01A"), comment("tc-01C"), comment("tc-01D", "user"), comment("pending-1")];
    const detail = detailOf({ timeline_read_through: undefined, timeline });
    expect(taskBound(task(), detail).through).toBe("tc-01C");
  });

  it.each([
    ["no cached detail", null],
    ["a stale detail", detailOf({ stale: true })],
    ["another task", detailOf({ task: { ...detailOf().task, id: "another" } })],
    ["another project", detailOf({ task: { ...detailOf().task, project_id: "another" } })],
    ["a detail older than the listed task", detailOf({ task: { ...detailOf().task, updated_at: "2026-12-15T09:59:59Z" } })],
    ["a paged detail without the cursor", detailOf({ timeline_read_through: undefined, has_more: true,
      timeline: [comment("tc-01A")] })],
    ["a synthetic cursor", detailOf({ timeline_read_through: "pending-1" })],
    ["a legacy detail with nothing eligible", detailOf({ timeline_read_through: undefined, timeline: [comment("tc-01A", "user")] })],
  ])("proves nothing from %s", (_, detail) => {
    expect(taskBound(task(), detail)).toBeNull();
  });
});

describe("createInboxReadBounds", () => {
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  function io(over = {}) {
    return {
      loadChat: vi.fn(async () => windowOf()),
      loadTask: vi.fn(async () => detailOf()),
      refreshChat: vi.fn(async () => true),
      refreshTask: vi.fn(async () => true),
      ...over,
    };
  }

  it("freezes synchronously from bounds prepared before the click", async () => {
    const bounds = createInboxReadBounds(io());
    const rows = [chat(), task()];
    bounds.prepare(rows);
    expect(bounds.freeze(rows)).toEqual({ ready: [], unproven: rows });
    await settle();
    const frozen = bounds.freeze(rows);
    expect(frozen.unproven).toEqual([]);
    expect(frozen.ready.map(one => [one.row, one.bound.through])).toEqual([[rows[0], 41], [rows[1], "tc-01B"]]);
  });

  it("prepares each unread row once until what the list says about it changes", async () => {
    const source = io();
    const bounds = createInboxReadBounds(source);
    bounds.prepare([chat(), chat({ key: "read", unreadCount: 0 }), chat({ key: "done", done: true })]);
    await settle();
    bounds.prepare([chat()]);
    await settle();
    expect(source.loadChat).toHaveBeenCalledTimes(1);
    bounds.prepare([chat({ unreadCount: 3, lastMessageMs: 11 })]);
    await settle();
    expect(source.loadChat).toHaveBeenCalledTimes(2);
  });

  it("retires the exact cache watch on replacement, proof or removal", async () => {
    const listeners = new Set();
    let value;
    const source = io({ loadChat: async () => value, watchChat: (_, read) => {
      listeners.add(read);
      return () => listeners.delete(read);
    } });
    const bounds = createInboxReadBounds(source);
    bounds.prepare([chat()]);
    await settle();
    const [old] = listeners;
    const changed = chat({ threadId: "replacement", unreadCount: 3 });
    bounds.prepare([changed]);
    await settle();
    expect(listeners.size).toBe(1);
    expect(listeners.has(old)).toBe(false);
    value = windowOf();
    await old();
    const [read] = listeners;
    await read();
    expect(bounds.freeze([changed]).unproven).toEqual([changed]);
    value = windowOf({ thread_id: "replacement" });
    await read();
    expect(listeners.size).toBe(0);
    expect(bounds.freeze([changed]).ready[0].bound.through).toBe(41);
    bounds.prepare([chat()]);
    await settle();
    expect(listeners.size).toBe(1);
    bounds.prepare([]);
    expect(listeners.size).toBe(0);
  });

  it("refreshes a cold conversation once, then reads the bound it wrote", async () => {
    const held = [undefined, windowOf({ deliveredSequence: 7 })];
    const source = io({ loadChat: vi.fn(async () => held.shift()) });
    const bounds = createInboxReadBounds(source);
    bounds.prepare([chat()]);
    await settle();
    expect(source.refreshChat).toHaveBeenCalledTimes(1);
    expect(bounds.freeze([chat()]).ready[0].bound.through).toBe(7);
  });

  it("leaves a row unproven when its refresh fails or still proves nothing", async () => {
    const source = io({ loadChat: vi.fn(async () => undefined), loadTask: vi.fn(async () => null),
      refreshChat: vi.fn(async () => { throw new Error("away"); }) });
    const bounds = createInboxReadBounds(source);
    const rows = [chat(), task()];
    bounds.prepare(rows);
    await settle();
    expect(bounds.freeze(rows)).toEqual({ ready: [], unproven: rows });
  });

  it("does not let a superseded load answer for the row's newer state", async () => {
    let release;
    const first = new Promise(resolve => { release = resolve; });
    const source = io({ loadChat: vi.fn().mockReturnValueOnce(first).mockResolvedValue(windowOf({ deliveredSequence: 50 })) });
    const bounds = createInboxReadBounds(source);
    bounds.prepare([chat()]);
    const newer = chat({ unreadCount: 3, lastMessageMs: 12 });
    bounds.prepare([newer]);
    await settle();
    release(windowOf({ deliveredSequence: 9 }));
    await settle();
    expect(bounds.freeze([newer]).ready[0].bound.through).toBe(50);
  });

  it("warms unproven rows again on request so a retry can succeed", async () => {
    const held = [undefined, undefined, windowOf({ deliveredSequence: 12 })];
    const source = io({ loadChat: vi.fn(async () => held.shift()) });
    const bounds = createInboxReadBounds(source);
    bounds.prepare([chat()]);
    await settle();
    expect(bounds.freeze([chat()]).unproven).toHaveLength(1);
    await bounds.refresh([chat()]);
    expect(source.refreshChat).toHaveBeenCalledTimes(2);
    expect(bounds.freeze([chat()]).ready[0].bound.through).toBe(12);
  });

  it("reads a task's detail only when the reader asks, never to paint", async () => {
    const held = [null, detailOf({ timeline_read_through: "tc-01C" })];
    const source = io({ loadTask: vi.fn(async () => held.shift()) });
    const bounds = createInboxReadBounds(source);
    bounds.prepare([task()]);
    await settle();
    expect(source.refreshTask).not.toHaveBeenCalled();
    expect(source.loadTask).toHaveBeenCalledTimes(1);
    expect(bounds.freeze([task()]).unproven).toHaveLength(1);
    await bounds.refresh([task()]);
    expect(source.refreshTask).toHaveBeenCalledTimes(1);
    expect(bounds.freeze([task()]).ready[0].bound.through).toBe("tc-01C");
  });

  it("forgets rows that left the unread set", async () => {
    const source = io();
    const bounds = createInboxReadBounds(source);
    bounds.prepare([chat()]);
    await settle();
    bounds.prepare([]);
    bounds.prepare([chat()]);
    await settle();
    expect(source.loadChat).toHaveBeenCalledTimes(2);
  });
});
