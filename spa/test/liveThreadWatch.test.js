import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { deleteCached, readCached, writeCached } from "../src/core/localCache.js";
import { followProjectedView } from "../src/core/liveProjectedView.js";
import { createThreadCache, threadHtml } from "../src/core/thread.js";
import { syncThreadWindow } from "../src/core/threadSync.js";
import { cacheDismissedPost } from "../src/core/conversationCache.js";

const address = { deviceId: "thread-watch", entityId: "owner", kind: "thread", sub: "a" };
const resource = "/v2/threads/a/messages";
const thread = { thread_id: "a", thread_generation_revision: 1 };
const wire = (position, body = `Reply ${position}`, updated = position) =>
  ({ id: `m${position}`, position: String(position), updated_position: String(updated), author: "agent", body });
const legacy = (item) => ({ type: "message", data: { id: item.id, sequence: Number(item.position),
  updated_sequence: Number(item.updated_position), role: item.author, body: item.body } });
const read = async () => (await readCached(address))?.value;
const messages = (first, last) => Array.from({ length: last - first + 1 }, (_, i) => wire(first + i));
const saved = (cursor, databaseId = "db") => ({ databaseId, resource, cursor, generation: 1 });

function source(first, last) {
  const items = messages(first, last);
  let head = last;
  const range = (after, limit) => {
    const remaining = items.filter((item) => Number(item.position) > after);
    return { ...thread, items: remaining.slice(0, limit).map(legacy), thread_last_sequence: head, has_more: remaining.length > limit };
  };
  return {
    items, range, get head() { return head; },
    edit(position, body) {
      const index = items.findIndex((item) => Number(item.position) === position);
      items[index] = wire(position, body, ++head);
      return items[index];
    },
    reply(body) { const item = wire(++head, body); items.push(item); return item; },
    get(path) {
      const params = new URL(path, "https://fixture.invalid").searchParams;
      const since = params.get("changed_since");
      return { ...thread, items: since ? items.filter((item) => Number(item.updated_position) > Number(since.slice(1))) : items.slice(-1),
        change_cursor: `c${head}` };
    },
  };
}

function open(model, { unreadAfter, request = (path) => model.get(path), call = (_method, params) =>
  model.range(params.after_sequence ?? 0, 50), databaseId = "db" } = {}) {
  let emit;
  let subscription;
  const bootstrap = vi.fn(({ revalidate, active }) => syncThreadWindow({ ...address, agentId: "a", threadId: "a", unreadAfter,
    call, revalidate, active,
  }));
  const http = vi.fn(async (path, method, _body, options) => {
    if (method === "PUT") { subscription = path.split("/").at(-1); return { read: resource }; }
    if (method === "GET") return request(path, options);
    return null;
  });
  const view = followProjectedView({
    session: { onPush: (listener) => { emit = listener; return () => {}; },
      watchStream: { binding: "b", databaseId, carriedData: true, request: http } },
    address, threadId: "a", active: () => true, bootstrap,
  });
  return {
    view, bootstrap, http,
    change: (fields = {}) => emit({ ...fields, type: "changed", resource, subscription }),
    async dispose() { view.dispose(); await deleteCached([address]); },
  };
}

it.each([false, true])("keeps the pre-walk edit after a refused first save with restart %s", async (restart) => {
  const model = source(1, 226);
  const next = Promise.withResolvers();
  const release = Promise.withResolvers();
  const call = vi.fn(async (_method, params) => {
    if (params.after_sequence === 62) { next.resolve(); await release.promise; }
    return model.range(params.after_sequence, 50);
  });
  const put = IDBObjectStore.prototype.put;
  let refused = false;
  const fault = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function(record, key) {
    if (!refused && record?.value?.v2Messages?.cursor === "c227") {
      refused = true;
      throw new DOMException("Refused the cursor write", "QuotaExceededError");
    }
    return put.call(this, record, key);
  });
  let active = open(model, { unreadAfter: 12, call });
  try {
    await next.promise;
    expect(active.http.mock.calls.map(([path]) => path)).toEqual([
      expect.stringMatching(/^\/v2\/subscriptions\//), resource + "?limit=1",
    ]);
    expect(call.mock.calls[0][1].after_sequence).toBe(12);
    model.edit(13, "Edited while v1 was paging");
    const notify = active.change();
    expect((await read()).items[0].data.body).toBe("Reply 13");
    expect((await read()).v2Messages).toMatchObject({ cursor: "c226", pending: true });
    release.resolve();
    expect(await active.view.ready).toBe(true);
    await notify;
    expect(refused).toBe(true);
    if (restart) {
      active.view.dispose();
      active = open(model, { unreadAfter: 12, call });
      await active.view.ready;
    }
    await vi.waitFor(async () => {
      const held = await read();
      expect(held.v2Messages.cursor).toBe("c227");
      expect(held.deliveredSequence).toBe(227);
      expect(held.items[0].data.body).toBe("Edited while v1 was paging");
      expect(held.items.map(({ data }) => data.sequence)).toEqual(messages(13, 226).map(({ position }) => Number(position)));
    }, { timeout: 2500 });
    expect(active.http.mock.calls.filter(([path]) => path.includes("changed_since")).map(([path]) => path))
      .toEqual(Array.from({ length: restart ? 1 : 2 }, () => resource + "?changed_since=c226"));
  } finally {
    release.resolve();
    fault.mockRestore();
    await active.dispose();
  }
});

it("revalidates the displayed rows after the app stops during a 410 hand-back", async () => {
  const model = source(1, 226);
  const startBaseline = Promise.withResolvers();
  const heldBaseline = Promise.withResolvers();
  await writeCached(address, { ...thread, items: model.items.map(legacy), deliveredSequence: 226, v2Messages: saved("c226") });
  const old = open(model, { request(path) {
    if (path.endsWith("changed_since=c226")) throw Object.assign(new Error("Expired"), { httpStatus: 410 });
    if (path.endsWith("limit=1")) { startBaseline.resolve(); return heldBaseline.promise; }
    return model.get(path);
  } });
  let reopened;
  try {
    await startBaseline.promise;
    old.view.dispose();
    expect((await read()).v2Messages).toMatchObject({ recheck: true });
    model.edit(13, "Edited before the app reopened");
    reopened = open(model);
    expect(await reopened.view.ready).toBe(true);
    expect((await read()).items[12].data.body).toBe("Edited before the app reopened");
    expect((await read()).v2Messages).toEqual(saved("c227"));
  } finally {
    heldBaseline.resolve(model.get(resource));
    if (reopened) await reopened.dispose();
    else await old.dispose();
  }
});

it("keeps a v1 dismissal after its v2 removal and a delayed v1 page", async () => {
  const model = source(1, 41);
  const failed = { type: "message", data: { ...legacy(model.items[40]).data, role: "user", delivery_status: "failed" } };
  const marker = { ...failed, data: { ...failed.data, delivery_status: "dismissed", updated_sequence: 42 } };
  const page = { ...thread, items: [failed], has_more: false, thread_last_sequence: 41 };
  const started = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  await writeCached(address, { ...thread, items: model.items.slice(0, 40).map(legacy), deliveredSequence: 40 });
  const oldPage = syncThreadWindow({ ...address, agentId: "a", threadId: "a", call: async () => {
    started.resolve();
    return delayed.promise;
  } });
  await started.promise;
  const active = open(model, { call: async (_method, { after_sequence: after }) => after === 40 ? page : model.range(after, 50) });
  try {
    expect(await active.view.ready).toBe(true);
    expect(await cacheDismissedPost(address, marker)).toBe(true);
    await active.change({ before: "c41", after: "c42", data: { items: [], removed: ["m41"] } });
    delayed.resolve(page);
    await oldPage;
    const held = await read();
    expect(held.items.filter(({ data }) => data.id === "m41")).toEqual([marker]);
    expect(held.v2Messages.cursor).toBe("c42");
  } finally {
    delayed.resolve(page);
    await active.dispose();
  }
});

it("applies a small carried reply with no follow-up and keeps an older edit behind the floor", async () => {
  const model = source(1, 227);
  await writeCached(address, { ...thread, items: model.items.slice(-50).map(legacy), deliveredSequence: 227, olderItemsRemain: true,
    v2Messages: saved("c227") });
  const active = open(model);
  try {
    expect(await active.view.ready).toBe(true);
    const count = active.http.mock.calls.length;
    const old = model.edit(13, "An edit outside this window");
    const reply = model.reply("Small carried reply");
    await active.change({ before: "c227", after: "c229", data: { items: [old, reply] } });
    expect(active.http.mock.calls.length).toBe(count);
    const held = await read();
    expect(threadHtml(held)).toContain("Small carried reply");
    expect(held.items.filter(({ data }) => data.id === "m229")).toHaveLength(1);
    expect(held.v2Messages.cursor).toBe("c229");
    const pager = createThreadCache();
    pager.seedWindow(held);
    expect(pager.olderPageParam()).toEqual({ before_sequence: 178 });
    expect(pager.windowFloorSequence()).toBe(178);
  } finally {
    await active.dispose();
  }
});

it("loads the v1 window when the first cursor request is temporarily unavailable", async () => {
  const model = source(1, 40);
  let failed = false;
  const active = open(model, { request(path) {
    if (path.endsWith("limit=1") && !failed) {
      failed = true;
      throw Object.assign(new Error("Temporarily unavailable"), { httpStatus: 503 });
    }
    return model.get(path);
  } });
  try {
    expect(await active.view.ready).toBe(true);
    expect((await read()).items).toHaveLength(40);
    expect((await read()).v2Messages).toBeUndefined();
    await vi.waitFor(async () => expect((await read()).v2Messages).toEqual(saved("c40")), { timeout: 2500 });
  } finally {
    await active.dispose();
  }
});

it.each([60, 3600])("recovers older edits from the saved cursor after %i seconds away", async (seconds) => {
  const model = source(1, 70);
  await writeCached(address, { ...thread, items: model.items.map(legacy), deliveredSequence: 70, v2Messages: saved("c70") });
  const start = Date.now();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start + seconds * 1000);
  model.edit(13, "Edited while away");
  const active = open(model);
  try {
    expect(await active.view.ready).toBe(true);
    const held = await read();
    expect(held.items.filter(({ data }) => data.id === "m13").map(({ data }) => data.body)).toEqual(["Edited while away"]);
    expect(active.http.mock.calls.filter(([, method]) => method === "GET").map(([path]) => path))
      .toEqual([resource + "?changed_since=c70"]);
  } finally {
    vi.useRealTimers();
    await active.dispose();
  }
});

it.each(["expired cursor", "invalid cursor", "changed database"])("uses v1 to revalidate retained rows after a %s", async (kind) => {
  const model = source(1, 226);
  await writeCached(address, { ...thread, items: model.items.map(legacy), deliveredSequence: 226,
    v2Messages: saved("c226", kind === "changed database" ? "previous-db" : "db") });
  model.edit(13, "Edited before the fresh baseline");
  const active = open(model, {
    request(path) {
      if (path.endsWith("changed_since=c226")) {
        throw Object.assign(new Error("Cursor unavailable"), kind === "invalid cursor"
          ? { httpStatus: 400, code: "invalid_cursor" } : { httpStatus: 410 });
      }
      return model.get(path);
    },
  });
  try {
    await active.view.ready;
    await vi.waitFor(async () => {
      const held = await read();
      expect(held.v2Messages).toEqual(saved("c227"));
      expect(held.items[12].data.body).toBe("Edited before the fresh baseline");
    }, { timeout: 3000 });
    expect(active.bootstrap.mock.calls.some(([options]) => options.revalidate)).toBe(true);
    expect(active.http.mock.calls.some(([path]) => path === resource + "?limit=1")).toBe(true);
  } finally {
    await active.dispose();
  }
});

it("hands a long change backlog back to v1 without saving a partial cursor", async () => {
  const model = source(1, 55);
  await writeCached(address, { ...thread, items: model.items.map(legacy), deliveredSequence: 55, v2Messages: saved("c55") });
  model.edit(1, "Revalidated by v1");
  let replayed = 0;
  const active = open(model, { request(path) {
    if (path.endsWith("changed_since=c55") || path.includes("?cursor=")) {
      return { ...thread, items: [wire(1, "Partial v2 replay", 56)], next_cursor: `page${++replayed}` };
    }
    return model.get(path);
  } });
  try {
    await active.view.ready;
    await vi.waitFor(async () => expect((await read()).v2Messages).toEqual(saved("c56")));
    expect(replayed).toBe(8);
    expect((await read()).items[0].data.body).toBe("Revalidated by v1");
  } finally {
    await active.dispose();
  }
});

it("refuses the first v2 save if a v1 page replaced the window during changed_since", async () => {
  const model = source(1, 50);
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  let heldFirst = false;
  const active = open(model, { request(path) {
    if (!heldFirst && path.includes("changed_since=")) { heldFirst = true; started.resolve(); return response.promise; }
    return model.get(path);
  } });
  try {
    await started.promise;
    const window = await read();
    await writeCached(address, { ...window, items: window.items.slice(10), olderItemsRemain: true });
    response.resolve({ ...thread, items: [wire(1, "From the replaced window", 51)], change_cursor: "stale-first" });
    await active.view.ready;
    expect((await read()).v2Messages).toMatchObject({ cursor: "c50", pending: true });
    await vi.waitFor(async () => expect((await read()).v2Messages).toEqual(saved("c50")), { timeout: 2500 });
    expect((await read()).items[0].data.sequence).toBe(11);
  } finally {
    response.resolve(model.get(resource));
    await active.dispose();
  }
});

it("drops a delayed v2 read after the same thread hands back to v1", async () => {
  const model = source(1, 80);
  const started = Promise.withResolvers();
  const late = Promise.withResolvers();
  let hold = false;
  const active = open(model, { request(path) {
    if (hold && path.endsWith("changed_since=c80")) { hold = false; started.resolve(); return late.promise; }
    return model.get(path);
  } });
  try {
    expect(await active.view.ready).toBe(true);
    hold = true;
    const outstanding = active.change();
    await started.promise;
    model.reply("Saved by v1 during the hand-back");
    const { v2Messages: _retired, ...window } = await read();
    await writeCached(address, { ...window, catchingUpThrough: 81 });
    await vi.waitFor(async () => expect((await read()).v2Messages).toEqual(saved("c81")), { timeout: 2500 });
    late.resolve({ ...thread, items: [wire(5, "Late old takeover", 82)], change_cursor: "stale-late" });
    await outstanding;
    const held = await read();
    expect(held.v2Messages.cursor).toBe("c81");
    expect(threadHtml(held)).toContain("Saved by v1 during the hand-back");
    expect(threadHtml(held)).not.toContain("Late old takeover");
  } finally {
    late.resolve(model.get(resource));
    await active.dispose();
  }
});
