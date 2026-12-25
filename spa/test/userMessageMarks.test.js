import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { drawsNoRow, isDismissedPost, isReaderMessage, timelineEntries } from "../src/core/thread.js";
import { trimThreadHistory } from "../src/core/threadRetention.js";
import { threadWindow } from "../src/core/threadSync.js";
import {
  USER_MARKS_RETRY_MS, createUserMarksReader, owesUserMarks, userMarksAbove, withReadMarks,
} from "../src/core/userMessageMarks.js";

const said = (sequence, over = {}) => ({ type: "message", data: { sequence, role: "user", body: `Said ${sequence}`, ...over } });
const reply = (sequence) => ({ type: "message", data: { sequence, role: "agent", body: `Reply ${sequence}` } });
const mark = (sequence) => ({ sequence, created_at: `2026-01-01T00:00:${String(sequence % 60).padStart(2, "0")}Z` });
const marksOf = (through, ...sequences) => ({ through, messages: sequences.map(mark) });
const windowOf = (items, over = {}) => ({
  thread_id: "t-1", items, deliveredSequence: items.at(-1)?.data.sequence || 0, olderItemsRemain: true, activityDigests: [], ...over,
});
const tickKeys = (window) => timelineEntries(window.items, "Agent", "c-1", [], { userMarksAbove: userMarksAbove(window) })
  .userTicks.map(({ key }) => key);

describe("which messages are the reader's own", () => {
  const cases = JSON.parse(readFileSync(resolve("../fixtures/api/user-messages.json"), "utf8"));
  it.each(cases)("agrees with the bridge on $name", ({ message, listed }) => {
    const item = { type: "message", data: { sequence: 1, ...message } };
    expect(isReaderMessage(item.data) && !drawsNoRow(item.data) && !isDismissedPost(item)).toBe(listed);
  });
});

describe("the ticks a window and its list make", () => {
  it("draws the listed messages above the window, then the window's own", () => {
    const window = windowOf([reply(90), said(95), reply(96), said(97)], { userMarks: marksOf(96, 3, 40, 95) });
    expect(tickKeys(window)).toEqual(["3", "40", "95", "97"]);
  });

  it("keeps the same ticks however much of the history is loaded", () => {
    const history = Array.from({ length: 100 }, (_, index) => (index % 10 === 2 ? said(index + 1) : reply(index + 1)));
    const userMarks = marksOf(100, ...history.filter(({ data }) => data.role === "user").map(({ data }) => data.sequence));
    const counts = [95, 60, 23, 1].map((from) => tickKeys(windowOf(history.slice(from - 1), { userMarks })));
    expect(new Set(counts.map(String)).size).toBe(1);
    expect(counts[0]).toHaveLength(10);
  });

  const staged = (over = {}) => ({ type: "message", data: { role: "user", body: "New", provisional: true, operation_id: "op-1", ...over } });
  it("gives a message being sent one tick, whichever of its receipt and its own row comes first", () => {
    const userMarks = marksOf(90, 3);
    const sending = windowOf([reply(90), staged()], { userMarks });
    const arrived = { thread_id: "t-1", items: [said(91, { operation_id: "op-1" })], thread_last_sequence: 91 };
    expect(tickKeys(sending)).toEqual(["3", "operation:op-1"]);
    const receipted = windowOf([reply(90), staged({ sequence: 91 })], { userMarks });
    expect(tickKeys(receipted)).toEqual(["3", "91"]);
    expect(tickKeys(threadWindow(sending, arrived))).toEqual(["3", "91"]);
    expect(tickKeys(threadWindow(receipted, arrived))).toEqual(["3", "91"]);
  });

  it("does not list a sending message twice when the list already has it", () => {
    const window = windowOf([staged({ sequence: 80 }), reply(90)], { userMarks: marksOf(90, 3, 80) });
    expect(tickKeys(window)).toEqual(["3", "80"]);
  });

  it("draws only what is held where nothing off the wire is", () => {
    expect(tickKeys(windowOf([staged()], { deliveredSequence: 0, userMarks: marksOf(90, 3) }))).toEqual(["operation:op-1"]);
  });
});

describe("the list through changes to the record", () => {
  it("is kept when a newer page replaces the window", () => {
    const held = windowOf([said(95)], { userMarks: marksOf(95, 3, 95) });
    const next = threadWindow(held, { thread_id: "t-1", items: [reply(300)], thread_last_sequence: 300, has_more: true }, { newest: true });
    expect(next.items.map(({ data }) => data.sequence)).toEqual([300]);
    expect(tickKeys(next)).toEqual(["3", "95"]);
    expect(owesUserMarks(next)).toBe(true);
  });

  it("owes nothing for messages that arrive at the end of the window", () => {
    const held = windowOf([said(95)], { userMarks: marksOf(95, 3, 95) });
    const next = threadWindow(held, { thread_id: "t-1", items: [said(96)], thread_last_sequence: 96 });
    expect(owesUserMarks(next)).toBe(false);
    expect(tickKeys(next)).toEqual(["3", "95", "96"]);
  });

  it("loses what the history limit removed", () => {
    const window = windowOf([said(95)], { userMarks: marksOf(95, 3, 40, 95) });
    expect(tickKeys(trimThreadHistory(window, { thread_id: "t-1", history_start_sequence: 40 }))).toEqual(["40", "95"]);
  });

  it("loses a message above the window once it is dismissed", () => {
    const held = windowOf([reply(95)], { userMarks: marksOf(95, 3, 40) });
    const next = threadWindow(held, { thread_id: "t-1", items: [reply(96)], thread_last_sequence: 96,
      dismissed_items: [said(40, { delivery_status: "dismissed" })] });
    expect(tickKeys(next)).toEqual(["3"]);
  });

  it("is not taken from a read of another generation, or one the record moved behind", () => {
    const found = { after: 0, through: 95, messages: [mark(3)], threadId: "t-1" };
    expect(withReadMarks(windowOf([reply(95)], { thread_id: "t-2" }), found)).toBeNull();
    expect(withReadMarks(windowOf([reply(95)]), { ...found, after: 50 })).toBeNull();
    expect(withReadMarks(null, found)).toBeNull();
  });
});

describe("reading the list", () => {
  const address = { deviceId: "d-1", entityId: "e-1", kind: "thread", sub: "a-1" };
  let cache;
  beforeEach(async () => {
    globalThis.indexedDB = new IDBFactory();
    globalThis.IDBKeyRange = IDBKeyRange;
    cache = await import("../src/core/localCache.js");
  });
  const request = (window, call, over = {}) => ({
    window, address, call, entityId: "e-1", agentId: "a-1", threadId: "t-1", active: () => true, ...over,
  });
  const answer = (messages, through, more = false) => ({
    thread_id: "t-1", messages: messages.map((sequence) => ({ id: `m-${sequence}`, ...mark(sequence) })),
    through_sequence: through, has_more: more, history_start_sequence: 0,
  });
  const held = async () => (await cache.readCached(address)).value;

  it("writes every page at once", async () => {
    const window = windowOf([reply(95)]);
    await cache.writeCached(address, window);
    const call = vi.fn().mockResolvedValueOnce(answer([3], 50, true)).mockImplementationOnce(async () => {
      expect((await held()).userMarks).toBeUndefined();
      return answer([60], 95);
    });
    await createUserMarksReader()(request(window, call));
    expect(call.mock.calls.map(([method, params]) => [method, params.after_sequence])).toEqual([
      ["thread.user_messages", 0], ["thread.user_messages", 50],
    ]);
    expect((await held()).userMarks).toEqual(marksOf(95, 3, 60));
  });

  it("asks only for what follows the list it has, and for nothing it covers", async () => {
    const window = windowOf([reply(300)], { userMarks: marksOf(95, 3) });
    await cache.writeCached(address, window);
    const call = vi.fn(async () => answer([120], 300));
    const read = createUserMarksReader();
    await read(request(window, call));
    expect(call.mock.calls[0][1].after_sequence).toBe(95);
    expect((await held()).userMarks).toEqual(marksOf(300, 3, 120));
    await read(request(await held(), call));
    await read(request(windowOf([said(1)], { olderItemsRemain: false }), call));
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("makes one read at a time, and waits after one fails", async () => {
    const window = windowOf([reply(95)]);
    await cache.writeCached(address, window);
    let time = 0;
    const read = createUserMarksReader({ now: () => time });
    const call = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(answer([3], 95));
    await Promise.all([read(request(window, call)), read(request(window, call))]);
    await read(request(window, call));
    expect(call).toHaveBeenCalledTimes(1);
    time = USER_MARKS_RETRY_MS;
    await read(request(window, call));
    expect((await held()).userMarks).toEqual(marksOf(95, 3));
  });

  it("stops when the conversation is left, and at a list that does not move", async () => {
    const window = windowOf([reply(95)]);
    await cache.writeCached(address, window);
    await createUserMarksReader()(request(window, async () => answer([3], 95), { active: () => false }));
    const stuck = vi.fn(async () => answer([], 0, true));
    await createUserMarksReader()(request(window, stuck));
    expect(stuck).toHaveBeenCalledTimes(1);
    expect((await held()).userMarks).toBeUndefined();
  });
});
