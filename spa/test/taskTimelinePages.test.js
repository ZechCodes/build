import { beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
const greeting = vi.hoisted(() => ({ paged: false, secrets: false }));
vi.mock("../src/core/changeEvents.js", () => ({ bridgeCapabilities: () => ({ tasks: { timelinePaged: greeting.paged, secretAttachments: greeting.secrets } }) }));

let pages, cache;
const entry = (id, at = id) => ({ type: "comment", id, created_at: at, body: id });
const record = (ids, cursor = null) => ({ task: { id: "t1", body: "saved body" },
  timeline: ids.map((id) => entry(id)), has_more: cursor !== null, next_cursor: cursor,
  timeline_read_through: ids.at(-1) || null });
const address = { deviceId: "d1", entityId: "p1", kind: "tracker-task", sub: "t1" };

beforeEach(async () => {
  vi.resetModules(); greeting.paged = false; greeting.secrets = false;
  globalThis.indexedDB = new IDBFactory(); globalThis.IDBKeyRange = IDBKeyRange;
  pages = await import("../src/core/taskTimelinePages.js");
  cache = await import("../src/core/localCache.js");
});

it("uses legacy task selectors until the current greeting advertises paging", () => {
  expect(pages.taskDetailReadParams("d1", "t1")).toEqual({ task_id: "t1" });
  greeting.paged = true;
  expect(pages.taskDetailReadParams("d1", "t1")).toEqual({ task_id: "t1", timeline_paged: true, limit: 50 });
  expect(pages.taskDetailReadParams("d1", "t1", "older")).toEqual({ task_id: "t1", timeline_paged: true, limit: 50, before: "older" });
  greeting.paged = false;
  expect(pages.taskDetailReadParams("d1", "t1", "older")).toBeNull();
});

it("uses a bounded anchor selector only with the current paging capability", () => {
  expect(pages.taskTimelineAnchorReadParams("d1", "t1", "tc-anchor")).toBeNull();
  greeting.paged = true;
  expect(pages.taskTimelineAnchorReadParams("d1", "t1", "tc-anchor"))
    .toEqual({ task_id: "t1", timeline_paged: true, limit: 50, timeline_anchor: "tc-anchor" });
});

it("retains complete-history service attention counters in full-task summary projections", async () => {
  const { fullTaskSummary } = await import("../src/core/taskSummaryProjection.js");
  expect(fullTaskSummary({ id: "t1", unread_count: 7, unread_agent_comments: 3, unread_mentions: 1, unread_service_mentions: 2 }))
    .toMatchObject({ unread_count: 7, unread_agent_comments: 3, unread_mentions: 1, unread_service_mentions: 2 });
});

it("preserves loaded older history and its continuation across an overlapping new head", () => {
  const held = record(["a", "b", "c"], "older-a");
  const incoming = record(["c", "d"], "older-c");
  incoming.timeline[0].body = "edited c";
  const next = pages.mergeTaskTimeline(held, incoming);
  expect(next.timeline.map((row) => row.id)).toEqual(["a", "b", "c", "d"]);
  expect(next.timeline[2].body).toBe("edited c");
  expect(next).toMatchObject({ has_more: true, next_cursor: "older-a" });
});

it.each([0, 3])("upgrades a cursorless legacy head at offset %i without losing the arriving continuation", (offset) => {
  const ids = ["a", "b", "c", "d", "e"];
  const held = { timeline: ids.map((id) => entry(id)), has_more: true };
  const incoming = { ...record([...ids.slice(offset), "f"], "before-upgraded"), timeline_incarnation: "store-one" };
  const next = pages.mergeTaskTimeline(held, incoming);
  expect(next.timeline).toEqual(incoming.timeline);
  expect(next).toMatchObject({ has_more: true, next_cursor: "before-upgraded", timeline_incarnation: "store-one" });
  const repeated = pages.mergeTaskTimeline(next, { ...incoming, next_cursor: "before-refreshed" });
  expect(repeated.timeline).toEqual(incoming.timeline);
  expect(repeated.next_cursor).toBe("before-upgraded");
});

it("does not reuse an unfenced cursor from a partially upgraded cached window", () => {
  const held = record(["a", "b", "c"], "unfenced-before-a");
  const incoming = { ...record(["c", "d"], "before-c"), timeline_incarnation: "store-one" };
  expect(pages.mergeTaskTimeline(held, incoming)).toMatchObject({
    timeline: incoming.timeline, has_more: true, next_cursor: "before-c", timeline_incarnation: "store-one",
  });
});

it("keeps a complete legacy timeline complete when a bounded head arrives", () => {
  const held = { timeline: ["a", "b", "c"].map((id) => entry(id)), has_more: false };
  const incoming = { ...record(["c", "d"], "before-c"), timeline_incarnation: "store-one" };
  const next = pages.mergeTaskTimeline(held, incoming);
  expect(next.timeline.map((row) => row.id)).toEqual(["a", "b", "c", "d"]);
  expect(next).toMatchObject({ has_more: false, next_cursor: null });
});

it("replaces a disjoint head instead of pretending the missing interval is loaded", () => {
  expect(pages.mergeTaskTimeline(record(["a", "b"], "old"), record(["d", "e"], "new")))
    .toMatchObject({ timeline: [entry("d"), entry("e")], next_cursor: "new", has_more: true });
  const complete = pages.mergeTaskTimeline({ ...record(["a", "b"], "old"), timeline_anchor_pages: { removed: { anchor: "removed" } } }, record(["b", "c"]));
  expect(complete.timeline).toEqual([entry("b"), entry("c")]);
  expect(complete.timeline_anchor_pages).toBeUndefined();
});

it("drops paging metadata on a complete legacy reply and can upgrade that cache again", () => {
  const complete = pages.mergeTaskTimeline(record(["b", "c"], "old"), { timeline: [entry("a"), entry("b"), entry("c")] });
  expect(complete.has_more).toBeUndefined(); expect(complete.next_cursor).toBeUndefined();
  const upgraded = pages.mergeTaskTimeline(complete, record(["c", "d"], "older-c"));
  expect(upgraded.timeline.map((row) => row.id)).toEqual(["a", "b", "c", "d"]);
  expect(upgraded).toMatchObject({ has_more: false, next_cursor: null });
});

it("prepends one older page atomically without accepting its task header or body", async () => {
  await cache.writeCached(address, { ...record(["c", "d"], "older-c"),
    task: { ...record([]).task, identities: { current: { name: "Current name" } } },
    timeline_identities: { current: { name: "Historical cached name" } } });
  const incoming = { ...record(["a", "b"], "older-a"), task: { id: "t1", body: "stale body",
    identities: { departed: { name: "Departed author" }, current: { name: "Old name" } } } };
  expect(await pages.prependTaskTimeline(address, "older-c", incoming)).toBe(true);
  const saved = (await cache.readCached(address)).value;
  expect(saved.task.body).toBe("saved body");
  expect(saved.timeline.map((row) => row.id)).toEqual(["a", "b", "c", "d"]);
  expect(saved.next_cursor).toBe("older-a");
  expect(saved.timeline_read_through).toBe("d");
  expect(saved.timeline_identities).toMatchObject({ departed: { name: "Departed author" }, current: { name: "Current name" } });
});

it("renews a rejected cursor without adopting the fresh head's task body", async () => {
  greeting.paged = true;
  await cache.writeCached(address, { ...record(["c", "d"], "legacy-before-c"), timeline_incarnation: "one" });
  const head = { ...record(["c", "d"], "v2:before-c"), timeline_incarnation: "one", timeline_history_basis: "new-head",
    task: { id: "t1", body: "wire body" } };
  const callRpc = vi.fn(async () => head);
  const renewed = await pages.renewTaskTimelineCursor(address, "legacy-before-c", { deviceId: "d1", taskId: "t1", callRpc });
  expect(callRpc).toHaveBeenCalledWith("tasks.get", { task_id: "t1", timeline_paged: true, limit: 50 });
  expect(renewed).toEqual({ cursor: "v2:before-c" });
  expect((await cache.readCached(address)).value).toMatchObject({
    next_cursor: "v2:before-c", timeline_history_basis: "new-head", task: { body: "saved body" },
  });
});

it("rejects older replies after cursor replacement, removal or owner retirement", async () => {
  const incoming = record(["a", "b"]);
  await cache.writeCached(address, record(["d", "e"], "new"));
  expect(await pages.prependTaskTimeline(address, "old", incoming)).toBe(false);
  expect(await pages.prependTaskTimeline(address, "new", incoming, () => false)).toBe(false);
  await cache.deleteCached([address]);
  expect(await pages.prependTaskTimeline(address, "new", incoming)).toBe(false);
});

it("renews a cursor without dropping or reordering the saved timeline", async () => {
  await cache.writeCached(address, record(["b", "c", "d"], "v2:retired"));
  const options = { deviceId: "d1", taskId: "t1", callRpc: async () => record(["d", "e"], "v2:fresh") };
  expect(await pages.renewTaskTimelineCursor(address, "v2:stale-owner", options)).toBeNull();
  expect(await pages.renewTaskTimelineCursor(address, "v2:retired", options)).toEqual({ cursor: "v2:fresh" });
  const reloaded = (await cache.readCached(address)).value;
  expect(reloaded.timeline.map((row) => row.id)).toEqual(["b", "c", "d", "e"]);
  expect(reloaded.next_cursor).toBe("v2:fresh");
  await cache.writeCached(address, reloaded);
  expect(await pages.prependTaskTimeline(address, "v2:fresh", record(["c"], "v2:older"))).toBe(true);
  expect((await cache.readCached(address)).value.timeline.map((row) => row.id)).toEqual(["b", "c", "d", "e"]);
});

it("keeps held timeline pagination when a full read loses ordinary content authority", async () => {
  const { captureTaskContentRead } = await import("../src/core/taskContentAuthority.js");
  const { writeTaskRecord } = await import("../src/core/trackerCache.js");
  const original = { id: "t1", project_id: "p1", number: 1, title: "Saved task", body: "Old body", watched: false,
    updated_at: "2026-11-04T10:00:00Z" };
  await cache.writeCached(address, { task: original, timeline: [entry("a")] });
  const contentRead = await captureTaskContentRead(address, { revalidate: "full" });
  await cache.writeCached(address, { task: { ...original, body: "Current body", updated_at: "2026-11-04T11:00:00Z" }, timeline: [entry("current")] });
  await writeTaskRecord("d1", "p1", "t1", { task: original, timeline: [entry("a")], has_more: true,
    next_cursor: "unaccepted-older-cursor", timeline_incarnation: "unaccepted-incarnation" }, { contentRead });
  const saved = (await cache.readCached(address)).value;
  expect(saved.task.body).toBe("Current body");
  expect(saved.timeline).toEqual([entry("current")]);
  expect(saved.next_cursor).toBeUndefined();
  expect(saved.timeline_incarnation).toBeUndefined();
  expect(saved.has_more).toBeUndefined();
});

it("preserves loaded older pages when the scoped journal publishes an overlapping task head", async () => {
  const { createScopedTaskSyncCache } = await import("../src/core/scopedTaskSyncCache.js");
  const writer = createScopedTaskSyncCache({ deviceId: "d1", projectId: "p1", scope: { kind: "task", task_id: "t1" }, bridgeIdentity: "d1" });
  await cache.writeCached(address, { ...record(["a", "b", "c"], "older-a"), timeline_incarnation: "synthetic-store" });
  const row = { ...record(["c", "d"], "older-c"), task: { id: "t1", project_id: "p1", title: "Current header", updated_at: "2026-11-04T12:00:00Z", watched: false } };
  expect(await writer.publish({ snapshot: true, capture: await writer.capture(),
    response: { cursor: "sync-new", incarnation: "synthetic-store", watermark: "2", bridge_epoch: "e1" },
    records: [{ kind: "task_head", key: "t1", revision: "2", row }] })).toBe(true);
  const saved = (await cache.readCached(address)).value;
  expect(saved.timeline.map((entry) => entry.id)).toEqual(["a", "b", "c", "d"]);
  expect(saved).toMatchObject({ next_cursor: "older-a", has_more: true, timeline_read_through: "d" });
});

it("upgrades a 3.34 scoped head with the same incarnation but no paging cursor", async () => {
  const { createScopedTaskSyncCache } = await import("../src/core/scopedTaskSyncCache.js");
  const writer = createScopedTaskSyncCache({ deviceId: "d1", projectId: "p1", scope: { kind: "task", task_id: "t1" }, bridgeIdentity: "d1" });
  const held = { ...record(["a", "b", "c"], "ignored"), timeline_incarnation: "synthetic-store" };
  delete held.next_cursor;
  await cache.writeCached(address, held);
  const row = { ...record(["c", "d"], "before-c"), task: { id: "t1", project_id: "p1", title: "Upgraded header", updated_at: "2026-11-04T12:00:00Z", watched: false } };
  expect(await writer.publish({ snapshot: true, capture: await writer.capture(),
    response: { cursor: "sync-upgraded", incarnation: "synthetic-store", watermark: "2", bridge_epoch: "e1" },
    records: [{ kind: "task_head", key: "t1", revision: "2", row }] })).toBe(true);
  const saved = (await cache.readCached(address)).value;
  expect(saved.timeline).toEqual(row.timeline);
  expect(saved).toMatchObject({ next_cursor: "before-c", has_more: true, timeline_incarnation: "synthetic-store" });
});

it("keeps a bounded anchor section separately without inventing a contiguous newest history", async () => {
  await cache.writeCached(address, { ...record(["y", "z"], "before-y"), timeline_incarnation: "store-one" });
  const anchor = { ...record(["a", "b"], "before-a"), timeline_incarnation: "store-one" };
  expect(await pages.keepTaskTimelineAnchor(address, "b", anchor)).toBe(true);
  const saved = (await cache.readCached(address)).value;
  expect(saved.timeline.map((row) => row.id)).toEqual(["y", "z"]);
  expect(saved.next_cursor).toBe("before-y");
  expect(saved.timeline_anchor_pages.b.timeline.map((row) => row.id)).toEqual(["a", "b"]);
  expect(saved.timeline_anchor_pages.b.anchor).toBe("b");
  expect(await pages.keepTaskTimelineAnchor(address, "missing", anchor)).toBe(false);
  expect(await pages.keepTaskTimelineAnchor(address, "b", { ...anchor, timeline_incarnation: "replaced-store" })).toBe(false);
  expect(await pages.keepTaskTimelineAnchor(address, "b", { ...anchor, timeline_incarnation: undefined })).toBe(false);
  expect(await pages.prependTaskTimeline(address, "before-y", { ...anchor, timeline_incarnation: undefined })).toBe(false);
  for (const id of ["one", "two", "three", "four"]) {
    await pages.keepTaskTimelineAnchor(address, id, { ...record([id]), timeline_incarnation: "store-one" });
  }
  const anchors = (await cache.readCached(address)).value.timeline_anchor_pages;
  expect(Object.keys(anchors)).toEqual(["one", "two", "three", "four"]);
  expect(anchors.b).toBeUndefined();
});

it("does not merge loaded history or anchors across a changed store incarnation", () => {
  const held = { ...record(["a", "b"], "older-a"), timeline_incarnation: "store-one", timeline_anchor_pages: { a: { anchor: "a" } } };
  const next = pages.mergeTaskTimeline(held, { ...record(["b", "c"], "older-b"), timeline_incarnation: "store-two" });
  expect(next.timeline.map((row) => row.id)).toEqual(["b", "c"]);
  expect(next.next_cursor).toBe("older-b");
  expect(next.timeline_anchor_pages).toBeUndefined();
});

it("refreshes retained pending-ask windows when an ask resolution changes", async () => {
  const held = { ...record(["a", "b"], "older-a"),
    timeline_anchor_pages: { z: { anchor: "z", timeline: [{ ...entry("z"), ask_pending: true }] } } };
  held.timeline[0].ask_pending = true;
  held.task.has_pending_asks = true;
  const incoming = record(["b", "c"], "older-b");
  Object.assign(incoming.task, { has_pending_asks: true, ask_resolution: "new-resolution" });
  const next = pages.mergeTaskTimeline(held, incoming);
  expect(next.timeline).toEqual(incoming.timeline);
  expect(next.timeline_anchor_pages).toBeUndefined();
  expect(next.next_cursor).toBe("older-b");
  await cache.writeCached(address, next);
  const old = { ...held, has_more: false, next_cursor: null };
  expect(await pages.prependTaskTimeline(address, "older-b", old)).toBe(false);
  expect(await pages.keepTaskTimelineAnchor(address, "a", old)).toBe(false);
});

it("keeps retained rows and clears old ask flags when no pending asks remain", () => {
  const held = record(["a", "b"], "older-a");
  held.timeline[0].ask_pending = true;
  held.task.has_pending_asks = true;
  const incoming = record(["b", "c"], "older-b");
  Object.assign(incoming.task, { has_pending_asks: false, ask_resolution: "answered" });
  const next = pages.mergeTaskTimeline(held, incoming);
  expect(next.timeline).toEqual([entry("a"), entry("b"), entry("c")]);
  expect(next.next_cursor).toBe("older-a");
});

it("re-reads older cached mentions when first receiving sticky ask coverage", () => {
  const held = record(["a", "b"], "older-a");
  held.timeline[0].mentions_user = true;
  const incoming = record(["b", "c"], "older-b");
  incoming.task.has_pending_asks = true;
  const next = pages.mergeTaskTimeline(held, incoming);
  expect(next.timeline).toEqual(incoming.timeline);
  expect(next.next_cursor).toBe("older-b");
});

it("selects the bounded secret detail for newest, older and anchor reads and fences a held account change", async () => {
  greeting.secrets = true;
  const expires_at = "2026-12-03T16:00:00Z";
  const ref = { secret_id: "sec_fixture", name: "FIXTURE", scope: "project", ttl_seconds: 60, expires_at };
  const answer = record(["a"]);
  answer.task.secrets = [{ ...ref, envelope: "synthetic-extra" }];
  answer.timeline[0].secrets = [];
  const callRpc = vi.fn(async () => answer);
  const owner = { deviceId: "d1", taskId: "t1", callRpc };
  for (const selector of [{}, { before: "older" }, { anchor: "a" }]) {
    const reply = await pages.requestTaskDetail({ ...owner, ...selector });
    expect(reply.answer.task.secrets).toEqual([ref]);
    expect(reply.accept()).toBe(true);
  }
  expect(callRpc.mock.calls.map(([method, params]) => [method, params])).toEqual([
    ["tasks.secretDetail", { task_id: "t1", timeline_paged: true, limit: 50 }],
    ["tasks.secretDetail", { task_id: "t1", timeline_paged: true, limit: 50, before: "older" }],
    ["tasks.secretDetail", { task_id: "t1", timeline_paged: true, limit: 50, timeline_anchor: "a" }],
  ]);
  const { App } = await import("../src/appState.js");
  let finish;
  const inFlight = pages.requestTaskDetail({ ...owner, callRpc: () => new Promise(resolve => { finish = resolve; }) });
  App.accountEpoch += 1;
  finish(answer);
  await expect(inFlight).resolves.toBeNull();
});

it("preserves immutable comment refs across legacy heads and fills the exact gap from an anchor", async () => {
  const old = record(["a", "b"], "old");
  old.timeline[0].secrets = [{ secret_id: "sec_a" }];
  const head = record(["a", "b", "c"]);
  const merged = pages.mergeTaskTimeline(old, head);
  expect(merged.timeline[0].secrets).toEqual(old.timeline[0].secrets);
  await cache.writeCached(address, merged);
  const bounded = record(["b"]);
  bounded.timeline[0].secrets = [];
  expect(await pages.supplementTaskCommentSecrets(address, "b", bounded, () => true)).toBe(true);
  expect((await cache.readCached(address)).value.timeline.map(row => row.secrets)).toEqual([old.timeline[0].secrets, [], undefined]);
  expect(await pages.supplementTaskCommentSecrets(address, "b", bounded, () => true)).toBe(false);
});

it("releases a stalled older read and aborts its transport before accepting another page", async () => {
  greeting.paged = true;
  const { ANSWER_TIMEOUT_MS, DEFAULT_RPC_TIMEOUT_MS } = await import("../src/core/sessionRpc.js");
  vi.useFakeTimers();
  try {
    let release;
    const callRpc = vi.fn().mockImplementationOnce(() => new Promise((done) => { release = done; }))
      .mockResolvedValueOnce(record(["a"]));
    const options = { deviceId: "d1", projectId: "p1", taskId: "t1", before: "older", callRpc };
    const first = pages.requestTaskDetail(options);
    const refused = expect(first).rejects.toThrow("before the deadline");
    await vi.advanceTimersByTimeAsync(ANSWER_TIMEOUT_MS + DEFAULT_RPC_TIMEOUT_MS);
    await refused;
    expect(callRpc.mock.calls[0][2].signal.aborted).toBe(true);
    expect((await pages.requestTaskDetail(options)).answer.timeline).toEqual([entry("a")]);
    release(record(["late"]));
  } finally {
    vi.useRealTimers();
  }
});
