import { beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { HISTORY_START, historyStartOf } from "../src/core/historyStart.js";

const message = (sequence) => ({ type: "message", data: { sequence, body: `message ${sequence}` } });
const call = (sequence) => ({ type: "event", data: { sequence, kind: "tool_call", summary: "Read a file" } });
const pending = { type: "message", data: { provisional: true, operation_id: "op", body: "pending" } };
const windowOf = (items, rest = {}) => ({ items, deliveredSequence: 50, olderItemsRemain: false, activityDigests: [], ...rest });
const address = { deviceId: "dev", entityId: "run", kind: "thread", sub: "conversation" };

describe("what the top of a held conversation is", () => {
  it.each([
    ["no window", null],
    ["a window with only the reader's own message", windowOf([pending])],
    ["the first message ever", windowOf([message(1), message(9)])],
    ["items without sequences", windowOf([{ type: "message", data: { body: "old wire" } }])],
    ["a partial page", windowOf([message(40)], { olderItemsRemain: true, historyStartSequence: 40 })],
    ["a folded run that starts at the first item",
      windowOf([call(40), message(41)], { activityDigests: [{ from_sequence: 1, through_sequence: 40 }] })],
    ["a boundary at the first item", windowOf([message(1)], { historyStartSequence: 1 })],
  ])("says nothing over %s", (_, window) => {
    expect(historyStartOf(window)).toBe(HISTORY_START.quiet);
  });

  it("says removed only where the retained start is reached", () => {
    expect(historyStartOf(windowOf([message(40)], { historyStartSequence: 40 }))).toBe(HISTORY_START.removed);
    expect(historyStartOf(windowOf([message(45)], { historyStartSequence: 40 }))).toBe(HISTORY_START.unchecked);
    expect(historyStartOf(windowOf([call(45)], { historyStartSequence: 40,
      activityDigests: [{ from_sequence: 40, through_sequence: 45 }] }))).toBe(HISTORY_START.removed);
  });

  it("offers a check for a cutoff nothing explains, and trusts it only for that floor", () => {
    expect(historyStartOf(windowOf([message(40)]))).toBe(HISTORY_START.unchecked);
    expect(historyStartOf(windowOf([message(40)], { historyCheckedFrom: 40 }))).toBe(HISTORY_START.noneStored);
    expect(historyStartOf(windowOf([message(45)], { historyCheckedFrom: 40 }))).toBe(HISTORY_START.unchecked);
    expect(historyStartOf(windowOf([message(45)], { historyCheckedFrom: 45, historyStartSequence: 40 }))).toBe(HISTORY_START.removed);
  });
});

describe("what the record remembers of a check", () => {
  let cache, widenCachedThread;
  beforeEach(async () => {
    vi.resetModules();
    globalThis.indexedDB = new IDBFactory();
    globalThis.IDBKeyRange = IDBKeyRange;
    cache = await import("../src/core/localCache.js");
    ({ widenCachedThread } = await import("../src/core/agentRailContext.js"));
  });
  const checked = async (window, page, before = 40) => {
    await cache.writeCached(address, window);
    await widenCachedThread(address, page, before);
    return (await cache.readCached(address)).value;
  };

  it("keeps an empty answer for the floor it was asked about, through later messages", async () => {
    const held = await checked(windowOf([message(40)]), { items: [], has_more: false });
    expect(held.historyCheckedFrom).toBe(40);
    const { threadWindow } = await import("../src/core/threadSync.js");
    expect(threadWindow(held, { items: [message(51)], has_more: false }).historyCheckedFrom).toBe(40);
  });

  it.each([
    ["an answer that does not say whether more remains", { items: [] }, 40],
    ["an answer about another floor", { items: [], has_more: false }, 60],
    ["an answer that still claims more", { items: [], has_more: true }, 40],
    ["an answer that brought messages", { items: [message(39)], has_more: false }, 40],
    ["an answer about another generation", { items: [], has_more: false, thread_id: "old" }, 40],
  ])("does not count %s", async (_, page, before) => {
    const held = await checked(windowOf([message(40)], { thread_id: "now" }), { thread_id: "now", ...page }, before);
    expect(held.historyCheckedFrom).toBeUndefined();
  });

  it("forgets the check with the conversation it was about", async () => {
    const { reconcileConversationGeneration } = await import("../src/core/conversationReset.js");
    await cache.writeCached(address, windowOf([message(40)], { thread_id: "old", historyCheckedFrom: 40, historyStartSequence: 40 }));
    await reconcileConversationGeneration({ deviceId: "dev", entityId: "run",
      agent: { id: "conversation", thread_id: "new", thread_generation_revision: 1 } });
    const { value } = await cache.readCached(address);
    expect(value.thread_id).toBe("new");
    expect(value.historyCheckedFrom).toBeUndefined();
    expect(value.historyStartSequence).toBeUndefined();
  });

  // A tip from a bridge older than `since_sequence` over a record of the
  // reader's own message alone: the few items it carries become the window.
  it("offers a check when a bare push tip became the whole window", async () => {
    const { threadWindow } = await import("../src/core/threadSync.js");
    const window = threadWindow({ items: [pending], deliveredSequence: 0, olderItemsRemain: false, activityDigests: [] },
      { items: [message(40), message(41)] });
    expect(historyStartOf(window)).toBe(HISTORY_START.unchecked);
  });
});
