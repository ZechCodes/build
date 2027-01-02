import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { IDBDatabase, IDBFactory, IDBKeyRange } from "fake-indexeddb";

const address = { deviceId: "dev-1", entityId: "run-1", kind: "thread", sub: "conversation-1" };
const message = (sequence, body) => ({ type: "message", data: { sequence, role: "agent", body } });
const windowAt = (...items) => ({
  items,
  deliveredSequence: items.at(-1)?.data.sequence || 0,
  activityDigests: [],
});

let cache;
let syncThreadWindow;
let REPAIRED_THREAD_ITEMS;

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  cache = await import("../src/core/localCache.js");
  ({ syncThreadWindow } = await import("../src/core/threadSync.js"));
  ({ REPAIRED_THREAD_ITEMS } = await import("../src/core/cacheThresholds.js"));
});

describe("thread dismissal capability", () => {
  it.each([
    [{}, {}],
    [{ threads: {} }, {}],
    [{ threads: { dismissFailed: false } }, {}],
    [{ threads: { dismissFailed: true } }, { include_dismissals: true }],
  ])("reads a page during sync and write refresh with capabilities %j", async (capabilities, dismissalParams) => {
    const events = await import("../src/core/changeEvents.js");
    const capabilityLookup = vi.spyOn(events, "bridgeCapabilities").mockReturnValue(capabilities);
    onTestFinished(() => { capabilityLookup.mockRestore(); });
    const { refreshWriteOperation } = await import("../src/core/writeOperationRefresh.js");
    const page = { items: [message(1, "reply")], thread_last_sequence: 1, has_more: false };
    const syncCall = vi.fn(async () => page);

    const synced = await syncThreadWindow({ ...address, conversationId: address.sub, call: syncCall });

    expect(syncCall).toHaveBeenCalledExactlyOnceWith("thread.page", {
      entity_id: address.entityId, limit: expect.any(Number), ...dismissalParams,
    }, expect.anything());
    expect(synced).toBe(true);

    const refreshCall = vi.fn(async () => page);
    const target = { entity_id: address.entityId, conversation_id: address.sub };
    await refreshWriteOperation({
      cache: { observePublication: async ({ canonical }) => canonical.map((entry) => entry.address) },
      frame: { refresh: [{ kind: "thread", id: address.sub }] },
      record: { deviceId: address.deviceId, request: { params: target } },
      authority: { active: () => true, call: refreshCall },
    });

    expect(refreshCall).toHaveBeenCalledExactlyOnceWith("thread.page", {
      ...target, newest: true, limit: expect.any(Number), ...dismissalParams,
    });
  });
});

describe("a thread page overtaken by connection restoration", () => {
  it("leaves a fresh cache window alone when its request becomes stale during the merge read", async () => {
    const first = message(1, "before restore");
    const fresh = message(3, "fresh after restore");
    const stale = message(2, "old connection page");
    await cache.writeCached(address, windowAt(first));

    let active = true;
    let resolveMergeRead;
    const mergeReadStarted = new Promise((resolve) => { resolveMergeRead = resolve; });
    let writeTransactions = 0;
    const originalTransaction = IDBDatabase.prototype.transaction;
    const transaction = vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (...args) {
      const opened = originalTransaction.apply(this, args);
      if (args[1] === "readwrite" && ++writeTransactions === 2) resolveMergeRead();
      return opened;
    });
    try {
      const syncing = syncThreadWindow({
        ...address,
        conversationId: address.sub,
        active: () => active,
        call: async () => {
          // The restored connection has already delivered the newer window
          // before the old request's page reaches its queued cache merge.
          await cache.writeCached(address, windowAt(first, fresh));
          return { items: [stale], thread_last_sequence: 2, has_more: false };
        },
      });

      await mergeReadStarted;
      active = false;
      await syncing;

      const saved = (await cache.readCached(address)).value;
      expect(saved.items.map((item) => item.data.body)).toEqual(["before restore", "fresh after restore"]);
      expect(saved.deliveredSequence).toBe(3);
    } finally {
      transaction.mockRestore();
    }
  });
});

// #120: a forward read walks the conversation's own order (bridge
// `thread.page` with `after_sequence` reads `sequence`), so an item under the
// cursor that changed in place while nobody was connected is never shipped by
// it — a delivery status, a settled message, a tool call's answer.
describe("a conversation that changed under the cursor while the device was away", () => {
  const user = (sequence, status, updated = sequence) => ({
    type: "message",
    data: { sequence, updated_sequence: updated, role: "user", body: `m${sequence}`, delivery_status: status },
  });

  it("opts in on a cold page and keeps a dismissal as a pagination boundary", async () => {
    const { greetBridge } = await import("../src/core/changeEvents.js");
    await greetBridge(async () => ({ api_version: "3.52.0", capabilities: ["threads.dismissFailed"] }), { deviceId: address.deviceId });
    const dismissed = user(10, "dismissed", 11);
    const call = vi.fn(async () => ({ thread_id: "generation", items: [], dismissed_items: [dismissed],
      oldest_sequence: 10, thread_last_sequence: 11, has_more: true }));

    await expect(syncThreadWindow({ ...address, conversationId: address.sub, call })).resolves.toBe(true);

    expect(call).toHaveBeenCalledExactlyOnceWith("thread.page", expect.objectContaining({ include_dismissals: true }), expect.anything());
    expect((await cache.readCached(address)).value).toMatchObject({ items: [dismissed], olderItemsRemain: true, deliveredSequence: 11 });
  });

  it("merges an older dismissal into a cache that last saw the message queued", async () => {
    const { greetBridge } = await import("../src/core/changeEvents.js");
    await greetBridge(async () => ({ api_version: "3.52.0", capabilities: ["threads.dismissFailed"] }), { deviceId: address.deviceId });
    const dismissed = user(1, "dismissed", 100);
    const tail = message(98, "newer cached reply");
    await cache.writeCached(address, windowAt(user(1, "queued"), tail));
    const item = message(99, "reply arrived while away");
    const call = vi.fn(async () => ({ items: [item], dismissed_items: [dismissed], thread_last_sequence: 100, has_more: false }));

    await expect(syncThreadWindow({ ...address, conversationId: address.sub, call })).resolves.toBe(true);

    expect(call).toHaveBeenCalledExactlyOnceWith("thread.page", expect.objectContaining({ include_dismissals: true }), expect.anything());
    expect((await cache.readCached(address)).value).toMatchObject({ items: [dismissed, tail, item], deliveredSequence: 100 });
  });

  it("reopens from the latest page when dismissals exceed the server's bound", async () => {
    const { greetBridge } = await import("../src/core/changeEvents.js");
    const { provisionalThreadItem } = await import("../src/core/thread.js");
    await greetBridge(async () => ({ api_version: "3.52.0", capabilities: ["threads.dismissFailed"] }), { deviceId: address.deviceId });
    const pending = provisionalThreadItem({ operationId: "pending", message: { body: "in the outbox" } });
    await cache.writeCached(address, { ...windowAt(user(1, "failed"), message(9, "stale window")),
      items: [user(1, "failed"), message(9, "stale window"), pending] });
    const current = message(400, "latest reply");
    const call = vi.fn()
      .mockResolvedValueOnce({ items: [current], dismissals_truncated: true, thread_last_sequence: 401, has_more: false })
      .mockResolvedValueOnce({ items: [current], thread_last_sequence: 401, has_more: true });

    await expect(syncThreadWindow({ ...address, conversationId: address.sub, call })).resolves.toBe(true);

    expect(call).toHaveBeenNthCalledWith(1, "thread.page", expect.objectContaining({ after_sequence: 9, include_dismissals: true }), expect.anything());
    expect(call.mock.calls[1][1]).not.toHaveProperty("after_sequence");
    expect((await cache.readCached(address)).value).toMatchObject({ items: [current, pending], deliveredSequence: 401 });
  });

  /** The bridge's two forward walks over one conversation (bridge
   *  thread/paging.rs): by `sequence`, the newest `limit` in `newest` mode,
   *  and `thread_last_sequence` the highest counter value any item wears. */
  const conversation = (items) => {
    const latest = (item) => Math.max(item.data.sequence, item.data.updated_sequence || 0);
    const asked = [];
    const call = async (method, params) => {
      asked.push(params);
      const after = items.filter((item) => item.data.sequence > params.after_sequence);
      const page = params.newest ? after.slice(-params.limit) : after.slice(0, params.limit);
      return {
        items: structuredClone(page),
        has_more: after.length > page.length,
        thread_total: items.length,
        thread_last_sequence: Math.max(...items.map(latest)),
      };
    };
    return { call, asked };
  };

  const sync = (call) => syncThreadWindow({ ...address, conversationId: address.sub, call });
  const saved = async () => (await cache.readCached(address)).value;
  const statusOf = (window, sequence) => window.items.find((item) => item.data.sequence === sequence).data.delivery_status;

  it.each([
    { unreadAfter: 5000, newest: 5200, requests: [5000, 5100], first: 5001 },
    { unreadAfter: null, newest: 5200, requests: [100], first: 5101 },
    { unreadAfter: 110, newest: 120, requests: [100], first: 99 },
    { unreadAfter: null, newest: 120, requests: [100], first: 99 },
  ])("bounds catch-up from 100 to $newest with unread after $unreadAfter", async ({ unreadAfter, newest, requests, first }) => {
    const { provisionalThreadItem } = await import("../src/core/thread.js");
    const pending = provisionalThreadItem({ operationId: "pending", message: { body: "sending" } });
    const fences = { historyStartSequence: 50, userMarks: { through: 98, messages: [{ sequence: 80 }] },
      thread_id: "chat", thread_generation_revision: 2, retired_thread_ids: ["old"] };
    const held = windowAt(message(99, "earlier"), message(100, "old end"));
    await cache.writeCached(address, { ...held, ...fences, items: [...held.items, pending], olderItemsRemain: true });
    const bridge = conversation(Array.from({ length: newest }, (_, i) => message(i + 1, "reply")));
    const call = async (...args) => ({ ...await bridge.call(...args), thread_id: "chat", thread_generation_revision: 2 });
    await syncThreadWindow({ ...address, conversationId: address.sub, unreadAfter, call });
    expect(bridge.asked.map(p => p.after_sequence)).toEqual(requests);
    if (unreadAfter !== null) expect(bridge.asked.every(p => !p.newest)).toBe(true);
    const result = await saved();
    expect(result).toMatchObject({ ...fences, deliveredSequence: newest, olderItemsRemain: true });
    expect(result.items.at(-1)).toEqual(pending);
    expect(result.items.slice(0, -1).map(item => item.data.sequence)).toEqual(
      Array.from({ length: newest - first + 1 }, (_, i) => first + i));
  });

  it("re-reads the recent items it holds and takes the changed one", async () => {
    await cache.writeCached(address, windowAt(user(1, "sent"), user(2, "sent"), user(3, "queued")));
    // While away: message 3 was delivered (counter 4), then message 5 posted.
    const bridge = conversation([user(1, "sent"), user(2, "sent"), user(3, "sent", 4), user(5, "queued")]);

    await sync(bridge.call);

    const window = await saved();
    expect(statusOf(window, 3)).toBe("sent");
    expect(window.items.map((item) => item.data.sequence)).toEqual([1, 2, 3, 5]);
    expect(window.deliveredSequence).toBe(5);
    expect(bridge.asked).toEqual([
      expect.objectContaining({ after_sequence: 3, limit: 100 }),
      expect.objectContaining({ after_sequence: 0 }),
    ]);
    expect(bridge.asked[1].newest).toBeUndefined();
  });

  it("asks once when every change past the cursor is on the forward page", async () => {
    await cache.writeCached(address, windowAt(user(1, "sent"), user(2, "queued")));
    const bridge = conversation([user(1, "sent"), user(2, "queued"), user(3, "sent", 4)]);

    await sync(bridge.call);

    expect(bridge.asked).toHaveLength(1);
    expect((await saved()).items.map((item) => item.data.sequence)).toEqual([1, 2, 3]);
  });

  it("re-reads no further back than the recent items it holds", async () => {
    const held = Array.from({ length: REPAIRED_THREAD_ITEMS + 10 }, (_, index) => user(index + 1, "sent"));
    await cache.writeCached(address, windowAt(...held));
    const changed = held.map((item) => (item.data.sequence === 1 ? user(1, "seen", held.length + 1) : item));
    const bridge = conversation(changed);

    await sync(bridge.call);

    expect(bridge.asked[1]).toEqual(expect.objectContaining({ after_sequence: 10, limit: REPAIRED_THREAD_ITEMS }));
    expect(statusOf(await saved(), 1)).toBe("sent");
  });

  it("adds nothing it did not already hold, and leaves the cursor where the forward read put it", async () => {
    await cache.writeCached(address, windowAt(user(4, "sent"), user(5, "queued")));
    const bridge = conversation([user(3, "sent"), user(4, "sent"), user(5, "sent", 7), user(6, "sent")]);
    // Between the two reads the bridge answers, a message the forward read
    // never saw is posted: the repair must not carry the cursor past it.
    const later = [user(3, "sent"), user(4, "sent"), user(5, "sent", 7), user(6, "sent"), user(8, "queued")];
    const call = async (method, params) => (params.limit === 100 ? bridge.call(method, params) : conversation(later).call(method, params));

    await sync(call);

    const window = await saved();
    expect(window.items.map((item) => item.data.sequence)).toEqual([4, 5, 6]);
    expect(statusOf(window, 5)).toBe("sent");
    expect(window.deliveredSequence).toBe(7);
  });

  // The forward read moves the cursor past the evidence that a repair is
  // owed. Whatever happens to the repair after it, the next read must still
  // know to make one.
  const awayWhileThreeWasDelivered = [user(1, "sent"), user(2, "sent"), user(3, "sent", 4), user(5, "queued")];

  it("repairs on the next read when the repair read failed", async () => {
    await cache.writeCached(address, windowAt(user(1, "sent"), user(2, "sent"), user(3, "queued")));
    const bridge = conversation(awayWhileThreeWasDelivered);
    let dropped = false;
    const call = async (method, params) => {
      if (params.limit === 50 && !dropped) {
        dropped = true;
        throw new Error("the connection dropped during the repair");
      }
      return bridge.call(method, params);
    };

    await sync(call);
    expect((await saved()).deliveredSequence).toBe(5);
    expect(statusOf(await saved(), 3)).toBe("queued");

    await sync(call);
    expect(statusOf(await saved(), 3)).toBe("sent");
    expect((await saved()).repairThrough).toBeUndefined();
  });

  it("repairs on the next read when the pass was stood down under the repair", async () => {
    await cache.writeCached(address, windowAt(user(1, "sent"), user(2, "sent"), user(3, "queued")));
    const bridge = conversation(awayWhileThreeWasDelivered);
    let active = true;
    let stoodDown = false;
    const call = async (method, params) => {
      if (params.limit === 50 && !stoodDown) {
        stoodDown = true;
        active = false;
      }
      return bridge.call(method, params);
    };

    await syncThreadWindow({ ...address, conversationId: address.sub, call, active: () => active });
    expect(statusOf(await saved(), 3)).toBe("queued");

    active = true;
    await syncThreadWindow({ ...address, conversationId: address.sub, call, active: () => active });
    expect(statusOf(await saved(), 3)).toBe("sent");
  });

  it("keeps what it owes across a reload", async () => {
    await cache.writeCached(address, windowAt(user(1, "sent"), user(2, "sent"), user(3, "queued")));
    const bridge = conversation(awayWhileThreeWasDelivered);
    const failing = async (method, params) => {
      if (params.limit === 50) throw new Error("the tab closed during the repair");
      return bridge.call(method, params);
    };
    await sync(failing);

    // A new page load: fresh modules over the same database.
    vi.resetModules();
    cache = await import("../src/core/localCache.js");
    ({ syncThreadWindow } = await import("../src/core/threadSync.js"));
    await sync(bridge.call);

    expect(statusOf(await saved(), 3)).toBe("sent");
  });

  it("keeps the debt a repair read before it cannot have paid", async () => {
    const { repairedThreadWindow } = await import("../src/core/threadSync.js");
    const held = { ...windowAt(user(1, "sent"), user(3, "queued")), repairThrough: 6 };
    const early = { items: [user(3, "sent", 4)], thread_last_sequence: 5 };

    const repaired = repairedThreadWindow(held, early);

    expect(statusOf(repaired, 3)).toBe("sent");
    expect(repaired.repairThrough).toBe(6);
    expect(repairedThreadWindow(repaired, { items: [], thread_last_sequence: 6 }).repairThrough).toBeUndefined();
  });
});

describe("an item arriving older than the copy held", () => {
  it("keeps the newer copy", async () => {
    const { mergeThreadItems } = await import("../src/core/thread.js");
    const newer = { type: "message", data: { sequence: 3, updated_sequence: 9, delivery_status: "seen" } };
    const older = { type: "message", data: { sequence: 3, updated_sequence: 4, delivery_status: "sent" } };
    expect(mergeThreadItems([newer], [older])).toEqual([newer]);
    expect(mergeThreadItems([older], [newer])).toEqual([newer]);
  });
});

describe("forward coverage and repair cursors", () => {
  const saved = async () => (await cache.readCached(address)).value;
  const sync = (call) => syncThreadWindow({ ...address, conversationId: address.sub, call });

  it("records an in-place-only forward watermark once and does not repair unchanged reads again", async () => {
    await cache.writeCached(address, windowAt(message(1, "old")));
    const updated = { ...message(1, "edited"), data: { ...message(1, "edited").data, updated_sequence: 4 } };
    const call = vi.fn(async (_method, params) => ({
      items: params.after_sequence === 0 ? [updated] : [],
      has_more: false, thread_last_sequence: 4,
    }));
    await sync(call);
    expect((await saved()).deliveredSequence).toBe(4);
    expect((await saved()).items).toEqual([updated]);
    expect((await saved()).repairThrough).toBeUndefined();
    await sync(call);
    await sync(call);
    expect(call.mock.calls.map(([, params]) => params.after_sequence)).toEqual([1, 0, 4, 4]);
  });

  it("retains debt after a failed repair while remembering the covered forward watermark", async () => {
    await cache.writeCached(address, windowAt(message(1, "old")));
    const call = vi.fn(async (_method, params) => {
      if (params.after_sequence === 0) throw new Error("repair unavailable");
      return { items: [], has_more: false, thread_last_sequence: 4 };
    });
    await sync(call);
    expect(await saved()).toMatchObject({ deliveredSequence: 4, repairThrough: 4 });
    await sync(call);
    expect(call.mock.calls.map(([, params]) => params.after_sequence)).toEqual([1, 0, 4, 0]);
  });

  it("never borrows the repair response watermark to cover a message not read forward", async () => {
    await cache.writeCached(address, windowAt(message(1, "old")));
    const call = vi.fn(async (_method, params) => params.limit === 100
      ? { items: [], has_more: false, thread_last_sequence: 3 }
      : { items: [message(1, "old"), message(4, "not forward")], has_more: false, thread_last_sequence: 4 });
    await sync(call);
    expect((await saved()).deliveredSequence).toBe(3);
    expect((await saved()).items.map((item) => item.data.sequence)).toEqual([1]);
  });

  it("preserves the generation revision when the first inline append omits it", async () => {
    const { threadWindow } = await import("../src/core/threadSync.js");
    const held = { ...windowAt(), thread_id: "thread-1", thread_generation_revision: 7, retired_thread_ids: ["retired"] };
    const next = threadWindow(held, { thread_id: "thread-1", items: [message(1, "first")] });
    expect(next.thread_generation_revision).toBe(7);
    expect(next.retired_thread_ids).toEqual(["retired"]);
    expect(next.items).toEqual([message(1, "first")]);
  });

  it("rejects a stale generation page arriving after a reset", async () => {
    await cache.writeCached(address, { ...windowAt(message(1, "old")), thread_id: "old", thread_generation_revision: 1 });
    const call = vi.fn(async () => {
      await cache.writeCached(address, { ...windowAt(), thread_id: "new", thread_generation_revision: 2 });
      return { thread_id: "old", items: [message(2, "stale")], has_more: false, thread_last_sequence: 3 };
    });
    await sync(call);
    expect(await saved()).toMatchObject({ thread_id: "new", thread_generation_revision: 2, deliveredSequence: 0, items: [] });
  });
});

describe("lean forward coverage", () => {
  it("repairs an in-place activity update once, then asks after its covered counter", async () => {
    const { greetBridge } = await import("../src/core/changeEvents.js");
    await greetBridge(async () => ({ api_version: "3.24.0", capabilities: ["threads.leanActivity"], push_events: false }), { deviceId: address.deviceId });
    const activity = (updated) => ({ type: "event", data: { sequence: 2, updated_sequence: updated, event: "tool_use", summary: "Read a.js" } });
    await cache.writeCached(address, windowAt(message(1, "start"), activity(2)));
    const call = vi.fn(async (_method, params) => ({
      items: params.after_sequence === 0 ? [message(1, "start"), activity(5)] : [],
      has_more: false, thread_last_sequence: 5,
    }));
    const request = { ...address, conversationId: address.sub, call };
    await syncThreadWindow(request);
    await syncThreadWindow(request);
    expect(call.mock.calls.map(([, params]) => params.after_sequence)).toEqual([2, 0, 5]);
    const held = (await cache.readCached(address)).value;
    expect(held.items.at(-1).data.updated_sequence).toBe(5);
    expect(held.repairThrough).toBeUndefined();
  });

  it("keeps the newest cold page as a backwards window when the reader has no unread cursor", async () => {
    await cache.writeCached(address, { ...windowAt(), thread_id: "thread-1", thread_generation_revision: 3, retired_thread_ids: ["old-thread"] });
    const call = vi.fn(async () => ({ items: [message(10, "new context")], thread_id: "thread-1", has_more: true, thread_last_sequence: 12 }));
    await syncThreadWindow({ ...address, conversationId: address.sub, call });
    const held = (await cache.readCached(address)).value;
    expect(held).toMatchObject({ deliveredSequence: 12, olderItemsRemain: true, thread_generation_revision: 3, retired_thread_ids: ["old-thread"] });
    expect(held.items.map((item) => item.data.sequence)).toEqual([10]);
    expect(held.repairThrough).toBeUndefined();
    expect(call).toHaveBeenCalledTimes(1);
  });
});

describe("capped repair coverage", () => {
  it("keeps debt when a repair cap omits a held item even though its snapshot counter is current", async () => {
    const { repairedThreadWindow } = await import("../src/core/threadSync.js");
    const held = { ...windowAt(message(1, "held"), message(100, "awaiting edit")), repairThrough: 103 };
    const partial = { items: [message(1, "held")], has_more: true, thread_last_sequence: 103 };
    const repaired = repairedThreadWindow(held, partial);
    expect((repaired || held).repairThrough).toBe(103);
    const complete = repairedThreadWindow(repaired || held, { ...partial, items: held.items });
    expect(complete.repairThrough).toBeUndefined();
    expect(complete.deliveredSequence).toBe(100);
  });
});

describe("sparse cached windows needing capped repair", () => {
  it("refreshes missing held representatives with bounded exact pages instead of repeating the same capped repair", async () => {
    const first = message(1, "start");
    const last = message(100, "old reply");
    await cache.writeCached(address, windowAt(first, last));
    const updated = { ...message(100, "edited reply"), data: { ...last.data, body: "edited reply", updated_sequence: 103 } };
    const items = [first, ...Array.from({ length: 98 }, (_, index) => ({
      type: "event", data: { sequence: index + 2, event: "tool_use", summary: "activity omitted from held window" },
    })), updated];
    const call = vi.fn(async (_method, params) => {
      const after = items.filter((item) => item.data.sequence > params.after_sequence);
      return { items: after.slice(0, params.limit), has_more: after.length > params.limit, thread_last_sequence: 103 };
    });
    const request = { ...address, conversationId: address.sub, call };
    await syncThreadWindow(request);
    const held = (await cache.readCached(address)).value;
    expect(held.items).toEqual([first, updated]);
    expect(held.deliveredSequence).toBe(103);
    expect(held.repairThrough).toBeUndefined();
    expect(call.mock.calls.map(([method, params]) => [method, params.after_sequence, params.limit])).toEqual([
      ["thread.page", 100, 100], ["thread.page", 0, 50], ["thread.page", 99, 1],
    ]);
    await syncThreadWindow(request);
    expect(call).toHaveBeenCalledTimes(4);
    expect(call.mock.calls.at(-1)[1].after_sequence).toBe(103);
  });
});

describe("bounded exact repair reads", () => {
  it.each(["unavailable", "wrong-generation", "wrong-sequence"])("retains debt after an %s exact copy and recovers on a later read", async (failure) => {
    const first = message(1, "start");
    const last = message(100, "old");
    const updated = { type: "message", data: { ...last.data, body: "edited", updated_sequence: 103 } };
    await cache.writeCached(address, { ...windowAt(first, last), thread_id: "thread-1", thread_generation_revision: 1 });
    let refuse = true;
    const call = vi.fn(async (_method, params) => {
      if (params.limit === 1) {
        expect(params.activity).toBeUndefined();
        expect(params.thread_id).toBe("thread-1");
        if (refuse && failure === "unavailable") throw new Error("offline");
        return { thread_id: refuse && failure === "wrong-generation" ? "thread-other" : "thread-1",
          items: [refuse && failure === "wrong-sequence" ? message(101, "unseen") : updated], thread_last_sequence: 110 };
      }
      return { thread_id: "thread-1", items: params.after_sequence === 0 ? [first] : [],
        has_more: params.after_sequence === 0, thread_last_sequence: 103 };
    });
    const request = { ...address, conversationId: address.sub, threadId: "thread-1", call };
    await syncThreadWindow(request);
    expect((await cache.readCached(address)).value).toMatchObject({ items: [first, last], deliveredSequence: 103, repairThrough: 103 });
    refuse = false;
    await syncThreadWindow(request);
    const held = (await cache.readCached(address)).value;
    expect(held.items).toEqual([first, updated]);
    expect(held.repairThrough).toBeUndefined();
    expect(held.deliveredSequence).toBe(103);
    expect(call.mock.calls.filter(([, params]) => params.limit === 1)).toHaveLength(2);
  });

  it("limits exact work to the fifty recent held representatives across a very sparse history", async () => {
    const heldItems = Array.from({ length: REPAIRED_THREAD_ITEMS + 10 }, (_, index) => message((index + 1) * 1000, "held"));
    await cache.writeCached(address, windowAt(...heldItems));
    const counter = heldItems.at(-1).data.sequence + 3;
    const call = vi.fn(async (_method, params) => {
      const remaining = Math.max(0, counter - 3 - params.after_sequence);
      const items = Array.from({ length: Math.min(params.limit, remaining) }, (_, index) => {
        const sequence = params.after_sequence + index + 1;
        return sequence % 1000 === 0 ? message(sequence, "held")
          : { type: "event", data: { sequence, event: "tool_use" } };
      });
      return { items, has_more: remaining > params.limit, thread_last_sequence: counter };
    });
    await syncThreadWindow({ ...address, conversationId: address.sub, call });
    const held = (await cache.readCached(address)).value;
    expect(held.items).toEqual(heldItems);
    expect(held.repairThrough).toBeUndefined();
    expect(held.deliveredSequence).toBe(counter);
    expect(call).toHaveBeenCalledTimes(REPAIRED_THREAD_ITEMS + 1);
    expect(call.mock.calls.filter(([, params]) => params.limit === 1)).toHaveLength(REPAIRED_THREAD_ITEMS - 1);
  });
});

describe("overlapping thread pages", () => {
  const page = (first, last) => ({
    items: Array.from({ length: last - first + 1 }, (_, index) => message(first + index, "reply")),
    has_more: true, thread_last_sequence: last,
  });

  it("joins overlapping ranges while preserving a push edit and a pending send", async () => {
    const pending = { type: "message", data: { provisional: true, operation_id: "pending", role: "user", body: "draft" } };
    await cache.writeCached(address, { ...windowAt(), items: [pending] });
    const late = Promise.withResolvers();
    const sent = Promise.withResolvers();
    const request = { ...address, conversationId: address.sub };
    const earlier = syncThreadWindow({ ...request, call: async () => {
      sent.resolve();
      return late.promise;
    } });
    await sent.promise;
    await syncThreadWindow({ ...request, call: async () => page(151, 250) });
    const newer = (await cache.readCached(address)).value;
    const edited = { ...message(175, "push edit"), data: { ...message(175, "push edit").data, updated_sequence: 251 } };
    await cache.writeCached(address, {
      ...newer, deliveredSequence: 251,
      items: newer.items.map((item) => item.data.sequence === 175 ? edited : item),
    });
    late.resolve(page(101, 200));
    await earlier;
    expect((await cache.readCached(address)).value).toMatchObject({
      items: [...page(101, 250).items.map((item) => item.data.sequence === 175 ? edited : item), pending],
      deliveredSequence: 251, olderItemsRemain: true,
    });
  });

  it.each([false, true])("keeps Earlier above the missing middle page (reverse=%s)", async (reverse) => {
    const replies = [Promise.withResolvers(), Promise.withResolvers()];
    const sent = [Promise.withResolvers(), Promise.withResolvers()];
    const reads = replies.map((reply, index) => syncThreadWindow({
      ...address, conversationId: address.sub,
      call: async (_method, params) => {
        sent[index].resolve(params.after_sequence);
        return reply.promise;
      },
    }));
    expect(await Promise.all(sent.map(({ promise }) => promise))).toEqual([undefined, undefined]);
    const pages = [page(101, 200), page(301, 400)];
    for (const index of reverse ? [1, 0] : [0, 1]) {
      replies[index].resolve(pages[index]);
      await reads[index];
    }
    const held = (await cache.readCached(address)).value;
    expect(held.items).toEqual(pages[1].items);
    expect(held.deliveredSequence).toBe(400);
    expect(held.olderItemsRemain).toBe(true);
    const { createThreadCache } = await import("../src/core/thread.js");
    const { createAgentRailContext } = await import("../src/core/agentRailContext.js");
    const thread = createThreadCache();
    thread.seedWindow(held);
    const call = vi.fn(async (_method, params) => {
      expect(params.before_sequence).toBe(301);
      return page(201, 300);
    });
    const rail = createAgentRailContext({ kind: "workspace", workspaceId: "workspace-1" });
    await rail.olderPage(call, { address, entityId: address.entityId, beforeSequence: thread.olderPageParam().before_sequence });
    expect(call).toHaveBeenCalledTimes(1);
    expect((await cache.readCached(address)).value).toMatchObject({
      items: [...page(201, 300).items, ...pages[1].items], deliveredSequence: 400, olderItemsRemain: true,
    });
  });
});

describe("the list of the user's own messages", () => {
  it("is read again after a dismissal delta that was cut short", async () => {
    const userMarks = { through: 90, messages: [{ sequence: 3, created_at: "" }] };
    await cache.writeCached(address, { ...windowAt(message(90, "held")), olderItemsRemain: true, userMarks });
    const call = vi.fn()
      .mockResolvedValueOnce({ items: [message(91, "new")], thread_last_sequence: 91, dismissals_truncated: true })
      .mockResolvedValueOnce({ items: [message(91, "new")], thread_last_sequence: 91, has_more: true });
    await syncThreadWindow({ ...address, conversationId: address.sub, call });
    const { value } = await cache.readCached(address);
    expect(value.items.map((item) => item.data.sequence)).toEqual([91]);
    expect(value.userMarks).toBeUndefined();
  });
});

describe("oldest unread first", () => {
  const saved = async () => (await cache.readCached(address)).value;
  const request = { ...address, conversationId: address.sub };
  const messages = (from, through) => Array.from({ length: through - from + 1 }, (_, index) => message(from + index));

  it.each([false, true])("publishes contiguous pages from a cold read cursor before the next request (lean=%s)", async (lean) => {
    const { greetBridge } = await import("../src/core/changeEvents.js");
    await greetBridge(async () => ({ api_version: "3.52.0", capabilities: lean ? ["threads.leanActivity"] : [] }), { deviceId: address.deviceId });
    const progress = [];
    const call = vi.fn(async (_method, params) => {
      const start = params.after_sequence ?? 0;
      if (start > 12) progress.push(await saved());
      const end = Math.min(start + params.limit, 226);
      return { items: messages(start + 1, end), has_more: end < 226, thread_last_sequence: 226 };
    });
    await syncThreadWindow({ ...request, call, unreadAfter: 12 });
    const first = lean ? 35 : 112;
    expect(call.mock.calls.map(([, params]) => params.after_sequence)).toEqual([12, first, first + 100]);
    expect(call.mock.calls.every(([, params]) => !params.newest)).toBe(true);
    expect(progress.map((held) => held.deliveredSequence)).toEqual([first, first + 100]);
    expect(progress[0]).toMatchObject({ items: messages(13, first), olderItemsRemain: true, forwardFrom: 12, catchingUpThrough: 226 });
    const complete = await saved();
    expect(complete).toMatchObject({ items: messages(13, 226), deliveredSequence: 226, olderItemsRemain: true, forwardFrom: 12 });
    expect(complete.catchingUpThrough).toBeUndefined();
  });

  it("resumes a dropped forward walk from its last creation, even after an edit and later dismissal", async () => {
    const items = messages(1, 3);
    items[0].data.updated_sequence = 10;
    const dismissed = { type: "message", data: { sequence: 8, role: "user", delivery_status: "dismissed", updated_sequence: 11 } };
    const call = vi.fn()
      .mockResolvedValueOnce({ items, has_more: true, thread_last_sequence: 11, dismissed_items: [dismissed] })
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ items: [...messages(4, 7), message(9)], has_more: false, thread_last_sequence: 11, dismissed_items: [dismissed] });
    await expect(syncThreadWindow({ ...request, call, unreadAfter: 0 })).resolves.toBe(false);
    expect(await saved()).toMatchObject({ items, deliveredSequence: 3, catchingUpThrough: 11, olderItemsRemain: false });
    await syncThreadWindow({ ...request, call });
    expect(call.mock.calls.slice(0, 3).map(([, params]) => params.after_sequence)).toEqual([0, 3, 3]);
    expect(await saved()).toMatchObject({ items: [...items, ...messages(4, 7), dismissed, message(9)], deliveredSequence: 11 });
  });

  it("does not let an old walk replace the unread window opened from another device's cursor", async () => {
    await cache.writeCached(address, windowAt(message(100)));
    const sent = Promise.withResolvers(), delayed = Promise.withResolvers();
    const old = syncThreadWindow({ ...request, call: vi.fn().mockImplementationOnce(() => {
      sent.resolve();
      return delayed.promise;
    }) });
    await sent.promise;
    const call = vi.fn().mockResolvedValue({ items: messages(5001, 5010), thread_last_sequence: 5010 });
    await syncThreadWindow({ ...request, call, unreadAfter: 5000 });
    delayed.resolve({ items: messages(101, 200), thread_last_sequence: 5010, has_more: true });
    await old;
    expect(await saved()).toMatchObject({ items: messages(5001, 5010), deliveredSequence: 5010 });
  });

  it("does not let a delayed latest-only seed overwrite a partial forward page", async () => {
    const released = Promise.withResolvers(), sent = Promise.withResolvers();
    const late = syncThreadWindow({ ...request, call: async () => { sent.resolve(); return released.promise; } });
    await sent.promise;
    const call = vi.fn().mockResolvedValueOnce({ items: messages(3, 5), has_more: true, thread_last_sequence: 15 });
    await syncThreadWindow({ ...request, call, unreadAfter: 2 });
    released.resolve({ items: messages(12, 15), has_more: true, thread_last_sequence: 15 });
    await late;
    expect(await saved()).toMatchObject({ items: messages(3, 5), deliveredSequence: 5, catchingUpThrough: 15 });
  });

  it("stops on a stalled page instead of declaring later rows delivered", async () => {
    await cache.writeCached(address, windowAt(message(1)));
    const call = vi.fn().mockResolvedValue({ items: [], has_more: true, thread_last_sequence: 10 });
    await expect(syncThreadWindow({ ...request, call })).resolves.toBe(false);
    expect(call).toHaveBeenCalledTimes(1);
    expect((await saved()).deliveredSequence).toBe(1);
  });
});

it("keeps walking after a large truncated dismissal delta instead of jumping to the latest page", async () => {
  const existing = message(1, "cached");
  await cache.writeCached(address, windowAt(existing));
  const call = vi.fn()
    .mockResolvedValueOnce({ items: [message(2)], has_more: true, thread_last_sequence: 5000, dismissals_truncated: true })
    .mockResolvedValueOnce({ items: [message(3)], has_more: true, thread_last_sequence: 5000, dismissals_truncated: true });
  await syncThreadWindow({ ...address, conversationId: address.sub, call });
  expect(call.mock.calls.map(([, params]) => params.after_sequence)).toEqual([1, 2, 3]);
  expect((await cache.readCached(address)).value).toMatchObject({ deliveredSequence: 3, catchingUpThrough: 5000,
    items: [message(2), message(3)], olderItemsRemain: true });
});
