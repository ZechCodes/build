import { beforeEach, expect, it, vi } from "vitest";
import { bulkReadMessage, createInboxMarkAllRead } from "../src/core/inboxMarkAllRead.js";

const chat = (id, over = {}) => ({ kind: "chat", key: `chat:${id}`, deviceId: "d", entityId: "run", agentId: id,
  threadId: `thread-${id}`, threadGeneration: 1, unreadCount: 2, lastMessageMs: 10, ...over });
const task = (id, over = {}) => ({ kind: "task", key: `task:${id}`, deviceId: "d", projectId: "p", taskId: id,
  unreadCount: 1, updatedMs: 5, lastMessageMs: 5, ...over });
const windowFor = (row, deliveredSequence) => ({ thread_id: row.threadId, thread_generation_revision: 1, deliveredSequence });
const detailFor = (through) => ({ task: { id: "t", project_id: "p", updated_at: new Date(5).toISOString() }, timeline_read_through: through });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

let windows, details, io, senders, bulk;
beforeEach(() => {
  windows = new Map();
  details = new Map();
  io = {
    loadChat: vi.fn(async (row) => windows.get(row.key)),
    loadTask: vi.fn(async (row) => details.get(row.key)),
    refreshChat: vi.fn(async () => {}),
    refreshTask: vi.fn(async () => {}),
  };
  senders = { chat: vi.fn(async () => true), task: vi.fn(async () => true) };
  bulk = createInboxMarkAllRead({ io, senders });
});

it("sends the bound each row held at the click, however the cache moves afterwards", async () => {
  const rows = [chat("a"), task("t")];
  windows.set("chat:a", windowFor(rows[0], 40));
  details.set("task:t", detailFor("tc-01"));
  bulk.prepare(rows);
  await settle();
  const running = bulk.run(rows);
  windows.set("chat:a", windowFor(rows[0], 41));
  details.set("task:t", detailFor("tc-02"));
  expect(await running).toEqual({ marked: 2, failed: 0, unproven: 0 });
  expect(senders.chat).toHaveBeenCalledWith(expect.objectContaining({ agentId: "a", threadId: "thread-a", through: 40 }));
  expect(senders.task).toHaveBeenCalledWith(expect.objectContaining({ taskId: "t", through: "tc-01" }));
});

it("leaves a row the cache has not proven unread and warms it for the next try", async () => {
  const rows = [chat("a"), chat("cold")];
  windows.set("chat:a", windowFor(rows[0], 7));
  bulk.prepare(rows);
  await settle();
  io.refreshChat.mockClear();
  io.refreshChat.mockImplementation(async (row) => { windows.set(row.key, windowFor(row, 9)); });
  expect(await bulk.run(rows)).toEqual({ marked: 1, failed: 0, unproven: 1 });
  expect(senders.chat).toHaveBeenCalledTimes(1);
  expect(io.refreshChat).toHaveBeenCalledWith(rows[1]);
  expect(await bulk.run([rows[1]])).toEqual({ marked: 1, failed: 0, unproven: 0 });
  expect(senders.chat).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: "cold", through: 9 }));
});

it("never sends for a finished or already read row", async () => {
  const rows = [chat("done", { done: true }), chat("read", { unreadCount: 0 })];
  for (const row of rows) windows.set(row.key, windowFor(row, 3));
  bulk.prepare(rows);
  await settle();
  expect(await bulk.run(rows)).toEqual({ marked: 0, failed: 0, unproven: 0 });
  expect(senders.chat).not.toHaveBeenCalled();
});

it("counts a refused or failed report and keeps going", async () => {
  const rows = [chat("a"), chat("b"), task("t")];
  for (const row of rows.slice(0, 2)) windows.set(row.key, windowFor(row, 3));
  details.set("task:t", detailFor("tc-01"));
  senders.chat.mockImplementation(async (bound) => bound.agentId !== "a");
  senders.task.mockRejectedValue(new Error("This machine is not connected."));
  bulk.prepare(rows);
  await settle();
  expect(await bulk.run(rows)).toEqual({ marked: 1, failed: 2, unproven: 0 });
});

it("refuses a second pass while one is running", async () => {
  const rows = [chat("a")];
  windows.set("chat:a", windowFor(rows[0], 3));
  let release;
  senders.chat.mockImplementation(() => new Promise((resolve) => { release = () => resolve(true); }));
  bulk.prepare(rows);
  await settle();
  const first = bulk.run(rows);
  expect(bulk.isRunning()).toBe(true);
  expect(await bulk.run(rows)).toBeNull();
  release();
  expect(await first).toEqual({ marked: 1, failed: 0, unproven: 0 });
  expect(bulk.isRunning()).toBe(false);
});

it("says what was marked and what stays unread", () => {
  expect(bulkReadMessage({ marked: 1, failed: 0, unproven: 0 })).toEqual({ text: "Marked 1 conversation read", retry: false });
  expect(bulkReadMessage({ marked: 3, failed: 0, unproven: 0 }).text).toBe("Marked 3 conversations read");
  expect(bulkReadMessage({ marked: 2, failed: 1, unproven: 1 }))
    .toEqual({ text: "Marked 2 read. 2 conversations could not be confirmed and stay unread. Try again.", retry: true });
  expect(bulkReadMessage({ marked: 0, failed: 0, unproven: 1 }).text)
    .toBe("1 conversation could not be confirmed and stays unread. Try again.");
  expect(bulkReadMessage({ marked: 0, failed: 0, unproven: 0 })).toEqual({ text: "Nothing to mark read", retry: false });
});
