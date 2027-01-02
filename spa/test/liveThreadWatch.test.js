import { expect, it, vi } from "vitest";
import { followThreadEvents } from "../src/core/liveThreadWatch.js";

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
  return { live, watch, emit, saved: () => saved };
}

const message = (id, position, body = "reply") => ({ id, position: String(position), updated_position: String(position), author: "agent", body });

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

it("reads a fresh tail after a bridge database change", async () => {
  const result = fixture(async (_path, method) => method === "PUT"
    ? { read: "/v2/threads/thread:a/messages" }
    : { items: [message("fresh", 1)], change_cursor: "new-database-tail" }, {
    thread_id: "thread:a",
    items: [{ type: "message", data: { id: "stale", sequence: 1 } }],
    v2Messages: { databaseId: "db", resource: "/v2/threads/thread%3Aa/messages", cursor: "old-database-tail" },
  }, "new-database");
  expect(await result.live.ready).toBe(true);
  expect(result.watch.request.mock.calls.filter(([, method]) => method === "GET").map(([path]) => path))
    .toEqual(["/v2/threads/thread%3Aa/messages"]);
  expect(result.saved().items.map(({ data }) => data.id)).toEqual(["fresh"]);
  expect(result.saved().v2Messages).toMatchObject({ databaseId: "new-database", cursor: "new-database-tail" });
  result.live.dispose();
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
