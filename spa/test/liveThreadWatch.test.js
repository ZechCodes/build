import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { followThreadEvents } from "../src/core/liveThreadWatch.js";
import { deleteCached, mergeCachedAtomically, readCached, writeCached } from "../src/core/localCache.js";
import { followProjectedView } from "../src/core/liveProjectedView.js";
import { createAgentRailContext } from "../src/core/agentRailContext.js";
import { createThreadCache, provisionalThreadItem, threadHtml } from "../src/core/thread.js";
import { syncThreadWindow, threadWindow } from "../src/core/threadSync.js";

function fixture(read, initial = null, databaseId = "db") {
  let saved = initial;
  let listener;
  const watch = { binding: "b", databaseId, carriedData: true, request: vi.fn(read) };
  const live = followThreadEvents({
    watch, threadId: "thread:a", active: () => true, bootstrap: () => true,
    subscribe: (accept) => { listener = accept; return () => { listener = undefined; }; },
    current: async () => saved,
    write: async (merge) => {
      const next = merge(saved);
      if (!next) return false;
      saved = next;
      return true;
    },
    clear: vi.fn(),
  });
  const emit = (before, after, items) => listener?.({ type: "changed", subscription: live.id,
    resource: "/v2/threads/thread:a/messages", before, after, data: { items, removed: [] } });
  return { live, watch, emit, saved: () => saved, replace: (next) => { saved = next; } };
}

const message = (id, position, body = "reply") => ({ id, position: String(position), updated_position: String(position), author: "agent", body });

it("reads from the IndexedDB cursor when one carried update starts after it", async () => {
  const resource = "/v2/threads/a/messages";
  const address = { deviceId: "test-device", entityId: "test-view", kind: "live-view" };
  await writeCached(address, { v2Messages: { databaseId: "db", resource, cursor: "c1" } });
  let listener;
  let reads = 0;
  const request = vi.fn(async (_path, method) => {
    if (method === "PUT") return { read: resource };
    if (method !== "GET") return null;
    reads += 1;
    return reads === 1 ? { items: [message("first", 1)], change_cursor: "c1" }
      : { items: [message("second", 2), message("third", 3)], change_cursor: "c3" };
  });
  const view = followProjectedView({
    session: { onPush: (accept) => { listener = accept; return () => {}; },
      watchStream: { binding: "binding", databaseId: "db", carriedData: true, request } },
    address, active: () => true,
    threadId: "a",
  });
  try {
    expect(await view.ready).toBe(true);
    await listener({ type: "changed", subscription: request.mock.calls[0][0].split("/").at(-1), resource,
      before: "c2", after: "c3", data: { items: [message("third", 3)] } });
    expect(request.mock.calls.filter(([, method]) => method === "GET").map(([path]) => path))
      .toEqual([resource + "?changed_since=c1", resource + "?changed_since=c1"]);
    const saved = (await readCached(address)).value;
    expect(saved.items.map(({ data }) => data.id)).toEqual(["first", "second", "third"]);
    expect(saved.v2Messages).toEqual({ databaseId: "db", resource, cursor: "c3" });
  } finally {
    view.dispose();
    await deleteCached([address]);
  }
});

it("buffers before PUT settles and applies a complete matching delta without another GET", async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const { live, watch, saved, emit } = fixture(async (_path, method) => {
    if (method === "PUT") { await held; return { read: "/v2/threads/thread:a/messages" }; }
    return { items: [message("m1", 1), message("m2", 2)], change_cursor: "c2" };
  });
  emit("c1", "c2", [message("m2", 2)]);
  release();
  await live.ready;
  expect(watch.request.mock.calls.filter(([, method]) => method === "GET")).toHaveLength(1);
  const reads = watch.request.mock.calls.length;
  await emit(saved().v2Messages.cursor, "c3", [message("m3", 3)]);
  expect(saved().items.map(({ data }) => data.id)).toEqual(["m1", "m2", "m3"]);
  expect(saved().v2Messages.cursor).toBe("c3");
  expect(watch.request).toHaveBeenCalledTimes(reads);
  live.dispose();
});

it("replays from the committed cursor and replaces the stale history after expiry", async () => {
  const result = fixture(async (path, method) => {
    if (method === "PUT") return { read: "/v2/threads/thread:a/messages" };
    if (path.includes("changed_since=")) throw Object.assign(new Error("expired"), { httpStatus: 410, code: "cursor_expired" });
    return { items: [message("new", 5)], change_cursor: "fresh" };
  }, { thread_id: "thread:a", items: [{ type: "message", data: { id: "stale", sequence: 1 } }],
    v2Messages: { databaseId: "db", resource: "/v2/threads/thread%3Aa/messages", cursor: "saved" } });
  expect(await result.live.ready).toBe(true);
  const requests = result.watch.request.mock.calls.filter(([, method]) => method === "GET");
  expect(requests.map(([path]) => path)).toEqual(["/v2/threads/thread%3Aa/messages?changed_since=saved", "/v2/threads/thread%3Aa/messages"]);
  expect(result.saved().items.map(({ data }) => data.id)).toEqual(["new"]);
  expect(result.saved().v2Messages.cursor).toBe("fresh");
  result.live.dispose();
});

it("retries from a changed cache cursor instead of landing an older in-flight reply", async () => {
  const resource = "/v2/threads/thread%3Aa/messages";
  const record = (cursor) => ({ v2Messages: { databaseId: "db", resource, cursor } });
  const result = fixture(async (path, method) => {
    if (method === "PUT") return { read: resource };
    if (path.includes("changed_since=c1")) {
      result.replace(record("c2"));
      return { items: [message("stale", 1)], change_cursor: "c2" };
    }
    return { items: [message("latest", 2)], change_cursor: "c3" };
  }, record("c1"));
  expect(await result.live.ready).toBe(true);
  expect(result.watch.request.mock.calls.filter(([, method]) => method === "GET").map(([path]) => path))
    .toEqual([resource + "?changed_since=c1", resource + "?changed_since=c2"]);
  expect(result.saved().items.map(({ data }) => data.id)).toEqual(["latest"]);
  expect(result.saved().v2Messages.cursor).toBe("c3");
  result.live.dispose();
});

it.each([60, 3600])("reinstalls after %i seconds away and merges a paged edit exactly once", async (seconds) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const now = Date.now();
    const initial = fixture(async (_path, method) => method === "PUT"
      ? { read: "/v2/threads/thread:a/messages" }
      : { items: [message("old", 1), message("keep", 2)], change_cursor: "before-sleep" });
    await initial.live.ready;
    initial.live.dispose();
    vi.setSystemTime(now + seconds * 1_000);

    const resumed = fixture(async (path, method) => {
      if (method === "PUT") return { read: "/v2/threads/thread:a/messages" };
      if (path.includes("changed_since=before-sleep")) {
        return { items: [{ ...message("old", 1, "edited while away"), updated_position: "3" }], next_cursor: "page-2" };
      }
      return { items: [message("new", 4)], change_cursor: "caught-up" };
    }, initial.saved());
    expect(await resumed.live.ready).toBe(true);
    const requests = resumed.watch.request.mock.calls.map(([path, method]) => [method, path]);
    expect(requests).toEqual([
      ["PUT", `/v2/subscriptions/${resumed.live.id}`],
      ["GET", "/v2/threads/thread%3Aa/messages?changed_since=before-sleep"],
      ["GET", "/v2/threads/thread%3Aa/messages?cursor=page-2"],
    ]);
    expect(resumed.saved().items.map(({ data }) => [data.id, data.sequence, data.body])).toEqual([
      ["old", 1, "edited while away"], ["keep", 2, "reply"], ["new", 4, "reply"],
    ]);
    expect(resumed.saved().v2Messages.cursor).toBe("caught-up");
    resumed.live.dispose();
  } finally {
    vi.useRealTimers();
  }
});

it.each(["expiry", "database change"])("can page older messages after %s replaces a formerly complete tail", async (reason) => {
  const result = fixture(async (path, method) => {
    if (method === "PUT") return { read: "/v2/threads/thread:a/messages" };
    if (path.includes("changed_since=")) {
      throw Object.assign(new Error("expired"), { httpStatus: 410, code: "cursor_expired" });
    }
    return {
      items: Array.from({ length: 50 }, (_value, i) => message(`fresh-${i + 2}`, i + 2)),
      change_cursor: "new-tail", next_cursor: "older-page", history_start_sequence: 1, thread_generation_revision: 2,
    };
  }, {
    thread_id: "thread:a",
    olderItemsRemain: false, historyStartSequence: 500, historyCheckedFrom: 510, thread_generation_revision: 1,
    items: [
      { type: "message", data: { id: "stale", sequence: 1 } },
      provisionalThreadItem({ operationId: "unsent", message: { body: "Draft" } }),
    ],
    v2Messages: { databaseId: "db", resource: "/v2/threads/thread%3Aa/messages", cursor: "old-database-tail" },
  }, reason === "expiry" ? "db" : "new-database");
  expect(await result.live.ready).toBe(true);
  expect(result.saved().items).toHaveLength(51);
  expect(result.saved().items.at(-1).data).toMatchObject({ operation_id: "unsent", body: "Draft" });
  expect(result.saved()).toMatchObject({ historyStartSequence: 1, thread_generation_revision: 2, v2Messages: { cursor: "new-tail" } });
  expect(result.saved().historyCheckedFrom).toBeUndefined();
  const ui = createThreadCache();
  expect(ui.seedWindow(result.saved())).toBe(true);
  expect(ui.hasOlderItems()).toBe(true);
  expect(ui.olderPageParam()).toEqual({ before_sequence: 2 });
  result.live.dispose();
});

it("keeps bounds from an empty tail on the first carried message", async () => {
  const result = fixture(async (_path, method) => method === "PUT"
    ? { read: "/v2/threads/thread:a/messages" }
    : { items: [], change_cursor: "start", history_start_sequence: 4, thread_generation_revision: 2 });
  expect(await result.live.ready).toBe(true);
  await result.emit("start", "first", [message("first", 5)]);
  expect(result.saved()).toMatchObject({ historyStartSequence: 4, thread_generation_revision: 2, deliveredSequence: 0 });
  result.live.dispose();
});

it("seeds paging bounds when the cache only holds a local draft", async () => {
  const result = fixture(async (_path, method) => method === "PUT"
    ? { read: "/v2/threads/thread:a/messages" }
    : { items: [message("existing", 5)], change_cursor: "head", next_cursor: "older", history_start_sequence: 3, thread_generation_revision: 2 },
  { items: [provisionalThreadItem({ operationId: "unsent", message: { body: "Pending" } })] });
  expect(await result.live.ready).toBe(true);
  expect(result.saved()).toMatchObject({ olderItemsRemain: true, historyStartSequence: 3, thread_generation_revision: 2, deliveredSequence: 0 });
  expect(result.saved().items.at(-1).data).toMatchObject({ operation_id: "unsent" });
  result.live.dispose();
});

it.each([
  { reopened: false, failure: "network" },
  { reopened: true, failure: "network" },
  { reopened: false, failure: "quota" },
])("retries full history after a $failure failure (reopened $reopened)", async ({ reopened, failure }) => {
  const address = { deviceId: "activity-fixture", entityId: "owner", kind: "thread", sub: "a" };
  const resource = "/v2/threads/a/messages";
  await writeCached(address, { thread_id: "a", deliveredSequence: reopened ? 0 : 9,
    ...(reopened ? {} : { catchingUpThrough: 20, forwardFrom: 8 }),
    v2Messages: reopened ? { databaseId: "db", resource, cursor: "messages", pendingTail: "messages" }
      : { databaseId: "db", resource, cursor: "expired" } });
  const request = async (path, method) => {
    if (method === "PUT") return { read: resource };
    if (method !== "GET") return null;
    if (reopened) return { items: [], change_cursor: "messages" };
    if (path.includes("changed_since=")) throw Object.assign(new Error("expired"), { httpStatus: 410 });
    return { items: [message("ten", 10), message("twelve", 12)], change_cursor: "messages", thread_generation_revision: 1 };
  };
  const legacyMessage = (sequence) => ({ type: "message", data: { sequence, role: "agent", body: `Message ${sequence}` } });
  const activity = { type: "event", data: { sequence: 11, event: "tool_use", summary: "Activity between the messages" } };
  const page = { thread_id: "a", thread_generation_revision: 1, thread_last_sequence: 12, items: [legacyMessage(10), activity, legacyMessage(12)] };
  const call = vi.fn(async () => page);
  if (failure === "network") call.mockResolvedValueOnce(null);
  const put = IDBObjectStore.prototype.put;
  let refused = false;
  const fault = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function(record, key) {
    if (failure === "quota" && !refused && record?.value?.items?.some(({ data }) => data.sequence === 11)) {
      refused = true;
      throw new DOMException("Refused the full thread write", "QuotaExceededError");
    }
    return put.call(this, record, key);
  });
  const sync = () => syncThreadWindow({
    deviceId: address.deviceId, entityId: address.entityId, agentId: address.sub, threadId: "a", call,
  });
  const view = followProjectedView({
    session: { onPush: () => () => {}, watchStream: { binding: "b", databaseId: "db", carriedData: true, request } },
    address, threadId: "a", active: () => true, bootstrap: sync,
  });
  try {
    expect(await view.ready).toBe(true);
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
    if (failure === "quota") await vi.waitFor(() => expect(refused).toBe(true));
    expect(call.mock.calls[0][1]).not.toHaveProperty("after_sequence");
    const pending = (await readCached(address)).value;
    expect(pending.v2Messages).toMatchObject({ cursor: "messages", pendingTail: "messages" });
    expect(pending.catchingUpThrough).toBeUndefined();
    expect(pending.forwardFrom).toBeUndefined();
    expect(pending.items.some(({ data }) => data.sequence === 11)).toBe(false);
    expect(refused).toBe(failure === "quota");
    await vi.waitFor(async () => {
      const ready = (await readCached(address)).value;
      expect(ready.v2Messages.pendingTail).toBeUndefined();
    }, { timeout: 2000 });
    expect(call).toHaveBeenCalledTimes(2);
    const held = (await readCached(address)).value;
    expect(held.items.filter(({ data }) => data.sequence === 11)).toHaveLength(1);
    expect(held).toMatchObject({ deliveredSequence: 12, v2Messages: { cursor: "messages" } });
    await mergeCachedAtomically(address, (current) => threadWindow(current, { ...page, thread_last_sequence: 13, items: [legacyMessage(13)] }));
    call.mockResolvedValue({ ...page, thread_last_sequence: 14, items: [legacyMessage(14)] });
    await sync();
    expect(call.mock.calls.at(-1)[1].after_sequence).toBe(13);
    expect((await readCached(address)).value.items.some(({ data }) => data.sequence === 11)).toBe(true);
  } finally {
    view.dispose();
    fault.mockRestore();
    await deleteCached([address]);
  }
});

it.each([
  { unreadAfter: 12, expired: false, failure: "quota" },
  { unreadAfter: 12, expired: true, failure: "network" },
  { unreadAfter: 0, expired: false, failure: "network" },
  { unreadAfter: 12, expired: false, failure: "network", prefix: true },
])("walks unread pages from $unreadAfter after a $failure failure (expired $expired)", async ({ unreadAfter, expired, failure, prefix }) => {
  const address = { deviceId: "unread-fixture", entityId: "owner", kind: "thread", sub: "a" };
  const resource = "/v2/threads/a/messages";
  const legacy = (position) => ({ type: "message", data: { id: `m${position}`, sequence: position, role: "agent", body: "Reply" } });
  const positions = (first, last) => Array.from({ length: last - first + 1 }, (_, offset) => first + offset);
  if (expired || prefix) await writeCached(address, {
    thread_id: "a", thread_generation_revision: 1, deliveredSequence: unreadAfter, items: positions(1, unreadAfter).map(legacy),
    ...(expired && { v2Messages: { databaseId: "db", resource, cursor: "expired", historyFence: "old-window" } }),
  });
  const request = vi.fn(async (path, method) => {
    if (method === "PUT") return { read: resource };
    if (method !== "GET") return null;
    if (path.includes("changed_since=expired")) throw Object.assign(new Error("expired"), { httpStatus: 410 });
    const items = path.includes("changed_since=") ? [] : positions(177, 226).map((position) => message(`m${position}`, position));
    return { items, change_cursor: "through-226", thread_generation_revision: 1 };
  });
  const cut = unreadAfter + 50;
  let refused = false;
  const call = vi.fn(async (_method, params) => {
    const after = params.after_sequence ?? 0;
    if (after === cut && failure === "network" && !refused) { refused = true; return null; }
    const last = Math.min(after + 50, 226);
    return { items: positions(after + 1, last).map(legacy), has_more: last < 226, oldest_sequence: after + 1,
      thread_id: "a", thread_generation_revision: 1, thread_last_sequence: 226 };
  });
  const put = IDBObjectStore.prototype.put;
  const fault = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function(record, key) {
    if (failure === "quota" && !refused && record?.value?.deliveredSequence === cut + 50) {
      refused = true;
      throw new DOMException("Refused the second unread page", "QuotaExceededError");
    }
    return put.call(this, record, key);
  });
  const view = followProjectedView({
    session: { onPush: () => () => {}, watchStream: { binding: "b", databaseId: "db", carriedData: true, request } },
    address, threadId: "a", unreadAfter: prefix ? undefined : unreadAfter, active: () => true,
    bootstrap: () => syncThreadWindow({ ...address, agentId: "a", threadId: "a", unreadAfter: prefix ? undefined : unreadAfter, call }),
  });
  try {
    expect(await view.ready).toBe(true);
    await vi.waitFor(() => expect(refused).toBe(true));
    const pending = (await readCached(address)).value;
    expect(pending.v2Messages).toMatchObject({ cursor: "through-226", deferredThrough: 226 });
    expect(pending.items.map(({ data }) => data.sequence)).toEqual(positions(expired || prefix ? 1 : unreadAfter + 1, cut));
    await vi.waitFor(async () => {
      const ready = (await readCached(address)).value;
      expect(ready.v2Messages.pendingTail).toBeUndefined();
      expect(ready.deliveredSequence).toBe(226);
    }, { timeout: 3000 });
    const recovered = (await readCached(address)).value;
    expect(recovered.items.filter(({ data }) => data.sequence > unreadAfter).map(({ data }) => data.sequence))
      .toEqual(positions(unreadAfter + 1, 226));
    expect(call.mock.calls.slice(0, 3).map(([, params]) => params.after_sequence)).toEqual([unreadAfter, cut, cut]);
    expect(recovered.v2Messages.cursor).toBe("through-226");
  } finally {
    view.dispose();
    fault.mockRestore();
    await deleteCached([address]);
  }
});

it("rejects a delayed legacy forward page from before a fresh v2 window", async () => {
  const address = { deviceId: "old-forward-fixture", entityId: "owner", kind: "thread", sub: "a" };
  const resource = "/v2/threads/a/messages";
  const rows = (first, last) => Array.from({ length: last - first + 1 }, (_, offset) => ({
    type: "message", data: { id: `m${first + offset}`, sequence: first + offset, role: "agent", body: "Reply" },
  }));
  const record = { thread_id: "a", thread_generation_revision: 1 };
  await writeCached(address, { ...record, items: rows(91, 100), deliveredSequence: 100,
    v2Messages: { databaseId: "db", resource, cursor: "expired", historyFence: "old" } });
  const started = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  const sync = (call) => syncThreadWindow({ ...address, agentId: "a", threadId: "a", call });
  const stale = sync(async (_method, params) => { started.resolve(params); return delayed.promise; });
  expect((await started.promise).after_sequence).toBe(100);
  const request = async (path, method) => {
    if (method === "PUT") return { read: resource };
    if (method !== "GET") return null;
    if (path.includes("changed_since=")) throw Object.assign(new Error("expired"), { httpStatus: 410 });
    return { items: rows(451, 500).map(({ data }) => message(data.id, data.sequence)), change_cursor: "through-500",
      thread_generation_revision: 1, history_start_sequence: 401 };
  };
  const view = followProjectedView({
    session: { onPush: () => () => {}, watchStream: { binding: "b", databaseId: "db", carriedData: true, request } },
    address, threadId: "a", active: () => true, bootstrap: () => sync(async () => ({
      ...record, items: rows(451, 500), thread_last_sequence: 500, history_start_sequence: 401,
    })),
  });
  try {
    expect(await view.ready).toBe(true);
    await vi.waitFor(async () => expect((await readCached(address)).value.v2Messages.pendingTail).toBeUndefined());
    const fresh = (await readCached(address)).value;
    delayed.resolve({ ...record, items: rows(101, 150), thread_last_sequence: 150 });
    expect(await stale).toBe(false);
    const current = (await readCached(address)).value;
    expect(current).toEqual(fresh);
    expect(current).toMatchObject({ deliveredSequence: 500, v2Messages: { cursor: "through-500" } });
    expect(current.v2Messages.pendingTail).toBeUndefined();
    expect(current.items[0].data.sequence).toBe(451);
  } finally {
    delayed.resolve(null);
    view.dispose();
    await deleteCached([address]);
  }
});

it.each([[12, false], [0, false], [12, true], [0, true]])(
"does not certify first unread at %i from a cached newest-only page with a saved cursor %s", async (unreadAfter, savedCursor) => {
  const address = { deviceId: "cached-tail", entityId: "owner", kind: "thread", sub: "a" };
  const resource = "/v2/threads/a/messages";
  const saved = Array.from({ length: 50 }, (_, i) => ({ type: "message", data: { id: `m${177 + i}`, sequence: 177 + i, role: "agent" } }));
  await writeCached(address, { thread_id: "a", thread_generation_revision: 1, deliveredSequence: 226,
    items: saved, olderItemsRemain: true,
    ...(savedCursor && { v2Messages: { databaseId: "db", resource, cursor: "old", historyFence: "newest-window" } }) });
  const request = vi.fn(async (_path, method) => method === "PUT" ? { read: resource }
    : { items: saved.map(({ data }) => message(data.id, data.sequence)), change_cursor: "newest", thread_generation_revision: 1 });
  const call = vi.fn(async () => ({ thread_id: "a", thread_generation_revision: 1,
    items: [{ type: "message", data: { sequence: unreadAfter + 1, role: "agent", body: "First unread" } }], thread_last_sequence: 226 }));
  const live = followProjectedView({
    session: { onPush: () => () => {}, watchStream: { binding: "b", databaseId: "db", carriedData: true, request } },
    address, threadId: "a", unreadAfter, active: () => true,
    bootstrap: () => syncThreadWindow({ ...address, agentId: "a", threadId: "a", unreadAfter, call }),
  });
  try {
    expect(await live.ready).toBe(true);
    await vi.waitFor(() => expect(call).toHaveBeenCalled());
    expect(request.mock.calls.find(([, method]) => method === "GET")[0]).toBe(resource);
    expect(call.mock.calls[0][1].after_sequence).toBe(unreadAfter);
  } finally {
    live.dispose();
    await deleteCached([address]);
  }
});

it.each(["held", "refused", "progress"])("shows a new reply while the unread walk is %s", async (mode) => {
  const address = { deviceId: "stalled-walk", entityId: "owner", kind: "thread", sub: "a" };
  const resource = "/v2/threads/a/messages";
  const delayed = Promise.withResolvers();
  const delayedTail = Promise.withResolvers();
  const delayedNewest = Promise.withResolvers();
  const pendingPage = Promise.withResolvers();
  let release = false;
  let newest = 226;
  let refusals = 0;
  let newestReads = 0;
  let watchId;
  let emit;
  const bounds = { thread_id: "a", thread_generation_revision: 1 };
  const latestBody = "A reply after the stalled unread page";
  const range = (first, last) => Array.from({ length: last - first + 1 }, (_, i) => {
    const position = first + i;
    return message(`m${position}`, position, position === 227 ? latestBody : `Reply ${position}`);
  });
  const page = (first, last) => ({ ...bounds, items: range(first, last).map(({ id, position, body }) => ({
    type: "message", data: { id, sequence: Number(position), body, role: "agent" },
  })), oldest_sequence: first, has_more: first === 178 || last < newest, thread_last_sequence: newest });
  const read = vi.fn(async (_method, params) => {
    if (params.after_sequence === 12) return page(13, 62);
    if (params.after_sequence === 62) {
      pendingPage.resolve();
      if (mode !== "refused") await delayed.promise;
      return page(63, 112);
    }
    if (params.after_sequence === 112) {
      await delayedNewest.promise;
      return page(113, 162);
    }
    if (params.after_sequence !== undefined) return null;
    await delayedNewest.promise;
    return page(178, 227);
  });
  const request = async (path, method) => {
    if (method === "PUT") { watchId = path.split("/").at(-1); return { read: resource }; }
    if (method !== "GET") return null;
    if (path === resource) newestReads += 1;
    if (mode === "progress" && newestReads === 2) await delayedTail.promise;
    const items = path.includes("changed_since=") ? [] : range(newest - 49, newest);
    return { items, change_cursor: `c${newest}`, next_cursor: "older", thread_generation_revision: 1 };
  };
  const put = IDBObjectStore.prototype.put;
  const fault = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function(record, key) {
    if (mode === "refused" && !release && record?.value?.deliveredSequence === 112) {
      refusals += 1;
      throw new DOMException("Unread page refused", "QuotaExceededError");
    }
    return put.call(this, record, key);
  });
  const sync = () => syncThreadWindow({ ...address, agentId: "a", threadId: "a", unreadAfter: 12, call: read });
  const view = followProjectedView({
    session: { onPush: (listener) => { emit = listener; return () => {}; },
      watchStream: { binding: "b", databaseId: "db", carriedData: true, request } },
    address, threadId: "a", unreadAfter: 12, active: () => true,
    bootstrap: sync,
  });
  try {
    expect(await view.ready).toBe(true);
    await pendingPage.promise;
    expect((await readCached(address)).value.deliveredSequence).toBe(62);
    if (mode === "held") {
      await emit({ type: "changed", resource, subscription: watchId });
      await vi.waitFor(() => expect(newestReads).toBe(2), { timeout: 4500 });
      expect((await readCached(address)).value.deliveredSequence).toBe(62);
    }
    if (mode === "refused") {
      await vi.waitFor(() => expect(refusals).toBeGreaterThanOrEqual(3), { timeout: 4500 });
      expect(newestReads).toBe(1);
      expect((await readCached(address)).value.deliveredSequence).toBe(62);
    }
    newest = 227;
    const change = emit({ type: "changed", resource, subscription: watchId, before: "c226", after: "c227", data: { items: range(227, 227) } });
    if (mode === "progress") {
      await vi.waitFor(() => expect(newestReads).toBe(2), { timeout: 4500 });
      delayed.resolve();
      await vi.waitFor(async () => expect((await readCached(address)).value.deliveredSequence).toBe(112));
      delayedTail.resolve();
      expect((await readCached(address)).value.deliveredSequence).toBe(112);
    }
    await vi.waitFor(async () => {
      const held = (await readCached(address)).value;
      expect(held.v2Messages.cursor).toBe("c227");
      expect(threadHtml(held)).toContain(latestBody);
    }, { timeout: 4500 });
    expect(release).toBe(false);
    if (mode === "refused") expect(refusals).toBeGreaterThanOrEqual(3);
    const window = (await readCached(address)).value;
    const pager = createThreadCache();
    pager.seedWindow(window);
    expect(pager.hasOlderItems()).toBe(true);
    expect(pager.olderPageParam()).toEqual({ before_sequence: 178 });
    expect(window.items.map(({ data }) => data.sequence)).toEqual(range(178, 227).map(({ position }) => Number(position)));
    const beforeTip = read.mock.calls.length;
    const tip = sync();
    await vi.waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(beforeTip));
    expect(read.mock.calls.slice(beforeTip).every(([, params]) => params.after_sequence === undefined)).toBe(true);
    if (mode === "held") await new Promise((resolve) => setTimeout(resolve, 2100));
    expect(threadHtml((await readCached(address)).value)).toContain(latestBody);
    release = true;
    delayed.resolve();
    delayedNewest.resolve();
    await change;
    await tip;
    await vi.waitFor(async () => {
      const held = (await readCached(address)).value;
      expect(held.v2Messages.pendingTail).toBeUndefined();
      expect(held.deliveredSequence).toBe(227);
      expect(held.items.filter(({ data }) => data.id === "m227")).toHaveLength(1);
    }, { timeout: 3500 });
  } finally {
    release = true;
    delayed.resolve();
    delayedNewest.resolve();
    delayedTail.resolve();
    view.dispose();
    fault.mockRestore();
    await deleteCached([address]);
  }
}, 20_000);

it("keeps an old edit behind the floor until successive older pages actually reach it", async () => {
  const address = { deviceId: "older-window", entityId: "owner", kind: "thread", sub: "a" };
  const resource = "/v2/threads/a/messages";
  const row = (position, body = `Row ${position}`) => ({ type: "message", data: {
    id: `m${position}`, sequence: position, role: position === 13 ? "user" : "agent", body,
  } });
  const rows = (first, last) => Array.from({ length: last - first + 1 }, (_, i) => row(first + i));
  await writeCached(address, { thread_id: "a", items: rows(178, 227), deliveredSequence: 227, olderItemsRemain: true,
    v2Messages: { databaseId: "db", resource, cursor: "c227", historyMode: "newest", historyFence: "current" } });
  let emit;
  let subscription;
  const request = async (path, method) => {
    if (method !== "PUT") return { items: [], change_cursor: "c227" };
    subscription = path.split("/").at(-1);
    return { read: resource };
  };
  const view = followProjectedView({ session: { onPush: (listener) => { emit = listener; return () => {}; },
    watchStream: { binding: "b", databaseId: "db", carriedData: true, request } },
  address, threadId: "a", active: () => true });
  try {
    expect(await view.ready).toBe(true);
    await emit({ type: "changed", resource, subscription, before: "c227", after: "c228", data: {
      items: [{ ...message("m13", 13, "Edited earlier user message"), updated_position: "228", author: "user" }],
    } });
    const pager = createThreadCache();
    const seed = async () => pager.seedWindow((await readCached(address)).value);
    await seed();
    expect(pager.windowFloorSequence()).toBe(178);
    expect((await readCached(address)).value.v2Messages.cursor).toBe("c228");

    const rail = createAgentRailContext({ kind: "project" });
    const call = vi.fn(async (_method, { before_sequence: before }) => ({ thread_id: "a", has_more: before > 63,
      items: before > 63 ? rows(before - 50, before - 1) : [row(13, "Edited earlier user message"), ...rows(14, before - 1)],
    }));
    for (const before of [178, 128, 78, 28]) {
      expect(pager.olderPageParam()).toEqual({ before_sequence: before });
      await rail.olderPage(call, { address, beforeSequence: before, entityId: "owner", agentId: "a", threadId: "a" });
      await seed();
    }
    expect(pager.windowFloorSequence()).toBe(13);
    const loaded = pager.readWindow().items;
    expect(loaded.map(({ data }) => data.sequence)).toEqual(rows(13, 227).map(({ data }) => data.sequence));
    expect(loaded[0].data.body).toBe("Edited earlier user message");
  } finally {
    view.dispose();
    await deleteCached([address]);
  }
});

it("keeps one covered window under shuffled pages, replies, edits and tips", async () => {
  const address = { deviceId: "shuffled-window", entityId: "owner", kind: "thread", sub: "a" };
  const resource = "/v2/threads/a/messages";
  let seed = 2240;
  const random = (size) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 8) % size;
  };
  const history = Array.from({ length: 32 }, (_, i) => message(`m${i + 1}`, i + 1));
  const legacy = (item) => ({ type: "message", data: { id: item.id, sequence: Number(item.position),
    updated_sequence: Number(item.updated_position), role: item.author, body: item.body } });
  const scope = { thread_id: "a", thread_generation_revision: 1 };
  let head = 32;
  let readPosition = 12;
  let subscription;
  let emit;
  const seen = new Set();
  const pending = [];
  const counters = [0, 0, 0, 0, 0];
  await writeCached(address, { ...scope, items: history.slice(-8).map(legacy), deliveredSequence: head, olderItemsRemain: true,
    v2Messages: { databaseId: "db", resource, cursor: `c${head}`, historyFence: "opening", historyMode: "unread" } });

  const request = async (path, method) => {
    if (method === "PUT") { subscription = path.split("/").at(-1); return { read: resource }; }
    if (method !== "GET") return null;
    const since = Number(new URL(path, "https://fixture.invalid").searchParams.get("changed_since")?.slice(1));
    return { ...scope, items: history.filter((item) => Number(item.updated_position) > since), change_cursor: `c${head}` };
  };
  const sync = (call) => syncThreadWindow({ ...address, agentId: "a", threadId: "a", unreadAfter: 12, call });
  const legacyPage = (items, more) => ({ ...scope, items: items.map(legacy), has_more: more, thread_last_sequence: head });
  const tip = async () => {
    const started = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const settled = sync(async (_method, params) => {
      const available = history.filter((item) => Number(item.position) > (params.after_sequence || 0));
      const page = legacyPage(available.slice(0, 8), available.length > 8);
      started.resolve(page);
      return reply.promise;
    });
    const page = await started.promise;
    pending.push(async () => { reply.resolve(page); await settled; });
  };
  const changed = (before, item) => emit({ type: "changed", resource, subscription,
    before: `c${before}`, after: `c${head}`, data: { items: [item] } });
  const window = async () => (await readCached(address)).value;
  const older = async () => {
    const pager = createThreadCache();
    pager.seedWindow(await window());
    if (!pager.hasOlderItems()) return;
    const rail = createAgentRailContext({ kind: "project" });
    await rail.olderPage(async (_method, { before_sequence: before }) => {
      const available = history.filter((item) => Number(item.position) < before);
      return legacyPage(available.slice(-8), available.length > 8);
    }, { address, beforeSequence: pager.olderPageParam().before_sequence, entityId: "owner", agentId: "a", threadId: "a" });
  };
  const assertCoverage = async () => {
    const pager = createThreadCache();
    pager.seedWindow(await window());
    const rows = pager.readWindow().items.map(({ data }) => data.sequence);
    const floor = pager.windowFloorSequence();
    expect(rows).toEqual(history.map(({ position }) => Number(position))
      .filter((position) => position >= floor && position <= rows.at(-1)));
    for (const position of rows) seen.add(position);
    const unread = history.filter(({ position }) => Number(position) > readPosition);
    if (!unread.some(({ position }) => Number(position) < floor)) readPosition = Math.max(readPosition, rows.at(-1));
    expect(history.every(({ position }) => Number(position) <= 12 || Number(position) > readPosition || seen.has(Number(position)))).toBe(true);
  };
  const operations = [
    tip,
    async () => { if (pending.length) await pending.splice(random(pending.length), 1)[0](); },
    async () => { const before = head++; const item = message(`m${head}`, head); history.push(item); await changed(before, item); },
    async () => {
      const before = head++;
      const i = random(20);
      history[i] = { ...history[i], body: "Edited earlier", updated_position: String(head) };
      await changed(before, history[i]);
    },
    older,
  ];
  const view = followProjectedView({ session: { onPush: (listener) => { emit = listener; return () => {}; },
    watchStream: { binding: "b", databaseId: "db", carriedData: true, request } }, address, threadId: "a", active: () => true });
  try {
    expect(await view.ready).toBe(true);
    for (let step = 0; step < 60; step += 1) {
      const operation = random(operations.length);
      counters[operation] += 1;
      await operations[operation]();
      await assertCoverage();
    }
    expect(counters.every((count) => count > 0)).toBe(true);
    while (pending.length) { await pending.pop()(); await assertCoverage(); }
  } finally {
    view.dispose();
    await deleteCached([address]);
  }
});

it.each(["task", "agent"])("commits an exact %s view delta without requesting its resource again", async (topic) => {
  const resource = topic === "task" ? "/v2/tasks/view/timeline?include=task" : "/v2/agents/view";
  let listener;
  let saved;
  const request = vi.fn(async (_path, method) => method === "PUT" ? { read: resource } : { items: [{ id: "previous" }], sync_cursor: "before" });
  const live = followThreadEvents({
    watch: { databaseId: "db", binding: "one", carriedData: true, request },
    definition: { resource, field: "appCursor", target: { topic }, validData: (data) => Array.isArray(data?.items) },
    active: () => true, bootstrap: () => {}, clear: () => {},
    subscribe: (accept) => { listener = accept; return () => { listener = undefined; }; },
    current: async () => saved,
    write: async (merge) => {
      const next = merge(saved);
      if (!next) return false;
      saved = next;
      return true;
    },
    apply: (held, data) => ({ ...held, items: [...(held?.items || []).filter((row) => !data.removed?.includes(row.id)), ...data.items] }),
  });
  await live.ready;
  await listener({ type: "changed", subscription: live.id, resource, before: "before", after: "after",
    data: { items: [{ id: "fresh" }], removed: ["previous"] } });
  expect(saved.appCursor.cursor).toBe("after");
  expect(saved.items).toEqual([{ id: "fresh" }]);
  expect(request.mock.calls.filter(([, method]) => method === "GET")).toHaveLength(1);
  live.dispose();
});
