/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;
const call = vi.fn();
let activeContext = null;
vi.mock("../src/core/inboxDevices.js", () => ({ verbCall: () => call }));
const listeners = new Set();
vi.mock("../src/core/deviceContexts.js", () => ({
  contextFor: () => activeContext, homeContext: () => ({ deviceId: "dev-1" }),
  captureDeviceGreeting: (context) => context?.greeting,
  onDeviceStateChanged: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
}));
const { markSeen } = await import("../src/core/inboxSeen.js");
const { cachedWriteOf, readCached, subscribeCache, wipeCache, writeCached } = await import("../src/core/localCache.js");
const { stampRow } = await import("../src/core/feedMerge.js");
const { branchCloseout } = await import("../src/core/branchFinish.js");
const address = { deviceId: "dev-1", entityId: "run-1", kind: "row", sub: "" };
const roster = (cursor) => ({
  kind: "project", run_id: "run-1",
  agents: [{ id: "agent-1", thread_id: "thread-1", read_through_sequence: cursor, unread_count: 12 - cursor }],
});
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
beforeEach(async () => {
  call.mockReset();
  activeContext = null;
  await wipeCache();
});
afterEach(async () => { await wipeCache(); });

it("keeps an accepted local mark-read across older device publications until bridge confirmation", async () => {
  const { createScopedDeviceSyncCache } = await import("../src/core/scopedDeviceSyncCache.js");
  const { deviceRecord, deviceRecords } = await import("./fixtures/deviceSync.js");
  const scope = { kind: "device" };
  const store = createScopedDeviceSyncCache({ deviceId: "dev-1", scope, bridgeIdentity: "dev-1" });
  const response = (cursor) => ({ status: "ok", incarnation: "seen-device", cursor, watermark: "1", head: "3", bridge_epoch: "epoch" });
  const records = deviceRecords();
  expect(await store.publish({ snapshot: true, records, capture: await store.capture(), expectedCursor: null, response: response("C1") })).toBe(true);
  const owner = { ...address, entityId: "owner-1" };
  const seeded = (await readCached(owner)).value;
  const confirmed = { ...seeded, unread: false, unread_count: 0, needs_attention: false, unread_reason: null,
    agents: seeded.agents.map((agent) => ({ ...agent, thread_generation_revision: 1,
      read_through_sequence: 5, unread_count: 0, unread_reason: null })) };
  call.mockImplementation(async (method) => method === "entity.seen" ? { ok: true } : { items: [confirmed] });
  expect(await markSeen("owner-1", "agent-1", 1, 5, "thread-1", "dev-1")).toBe(true);
  expect((await readCached(owner)).value.agents[0].read_through_sequence).toBe(5);
  const feed = { ...address, entityId: "", kind: "feed" };
  await vi.waitFor(async () => expect((await readCached(feed)).value.items.find((row) => row.entity_id === "owner-1").unread_count).toBe(0));
  const prior = records.find((record) => record.kind === "inbox_conversation");
  expect(await store.publish({ records: [deviceRecord(prior.kind, prior.key, prior.row, "2")],
    capture: await store.capture(), expectedCursor: "C1", response: response("C2") })).toBe(true);
  expect((await readCached(owner)).value).toMatchObject({ unread_count: 0, agents: [{ read_through_sequence: 5, unread_count: 0 }] });
  expect(await store.publish({ records: [deviceRecord(prior.kind, prior.key,
    { ...prior.row, read_through_sequence: "5", unread_count: 0, unread_reason: null }, "3")],
    capture: await store.capture(), expectedCursor: "C2", response: response("C3") })).toBe(true);
  expect((await readCached(owner)).value.unread_count).toBe(0);
});

it("keeps the latest observed read cursor when overlapping older-bridge roster refreshes finish", async () => {
  await writeCached(address, roster(10));
  const older = deferred();
  const newer = deferred();
  let pulls = 0;
  call.mockImplementation(async (method) => {
    if (method === "entity.seen") return { ok: true };
    pulls += 1;
    return pulls === 1 ? older.promise : newer.promise;
  });
  const first = markSeen("run-1", "agent-1", 1, 11, "thread-1", "dev-1");
  await vi.waitFor(() => expect(pulls).toBe(1));
  const second = markSeen("run-1", "agent-1", 1, 12, "thread-1", "dev-1");
  // Let the second RPC and its pre-read capture happen before the older reply.
  await new Promise((done) => setTimeout(done, 20));
  older.resolve({ items: [], runs: [roster(11)] });
  await first;
  await vi.waitFor(() => expect(pulls).toBe(2));
  newer.resolve({ items: [], runs: [roster(12)] });
  await second;
  expect((await readCached(address)).value.agents[0].unread_count).toBe(0);
});

it("preserves unwatched owner detail and closeout when only a List digest names its read cursor", async () => {
  const detail = stampRow({
    ...roster(11), kind: "branch", project_id: "p1", branch: "build/test", state: "building", can_finish: true,
    finish: { warnings: ["Unpublished commits"] },
  }, "dev-1");
  Object.assign(detail.agents[0], {
    watched: false, conversation_id: "conversation-1", surface_session_generation: "session-4",
    surfaces: { goal: { text: "review task" } },
  });
  expect(branchCloseout(detail).shown).toBe(true);
  await writeCached(address, detail);
  const listed = {
    ...roster(12), project_id: "p1", branch: "build/test", state: "building", can_finish: false,
  };
  delete listed.kind;
  Object.assign(listed.agents[0], {
    watched: false, conversation_id: "conversation-1", surface_session_generation: "session-4",
  });
  call.mockImplementation(async (method) => method === "entity.seen" ? { ok: true } : { items: [], runs: [listed] });
  await expect(markSeen("run-1", "agent-1", 1, 12, "thread-1", "dev-1")).resolves.toBe(true);
  const after = (await readCached(address)).value;
  expect.soft(after.agents[0].unread_count).toBe(0);
  expect.soft(after.agents[0].read_through_sequence).toBe(12);
  expect.soft(after.agents[0].surfaces).toEqual(detail.agents[0].surfaces);
  expect.soft(after.can_finish).toBe(true);
  expect.soft(after.finish).toEqual(detail.finish);
  expect.soft(branchCloseout(after).shown).toBe(true);
});

it("keeps the write stamp and sends no announcement when the pushed read roster is already current", async () => {
  const pushed = stampRow(roster(12), "dev-1");
  await writeCached(address, pushed);
  const before = await readCached(address);
  const announce = vi.fn();
  const unsubscribe = subscribeCache(address, announce);
  call.mockImplementation(async (method) => method === "entity.seen" ? { ok: true } : { items: [], runs: [roster(12)] });
  try {
    await expect(markSeen("run-1", "agent-1", 1, 12, "thread-1", "dev-1")).resolves.toBe(true);
    const after = await readCached(address);
    expect.soft(after.value).toEqual(before.value);
    expect.soft(cachedWriteOf(after)).toBe(cachedWriteOf(before));
    expect.soft(announce).not.toHaveBeenCalled();
  } finally {
    unsubscribe();
  }
});

it("announces each markSeen row write immediately while project-owner repair is held", async () => {
  activeContext = { session: {}, cacheScope: {}, active: () => true,
    adapter: { capabilities: { agents: { projectWorkers: true } } } };
  await writeCached(address, roster(10));
  await writeCached({ ...address, kind: "project-agents" }, {
    entity_id: "run-1", pinned_agent_id: "agent-1", agents: roster(10).agents,
  });
  const repair = deferred();
  let cursor = 11;
  call.mockImplementation(async (method) => {
    if (method === "entity.seen") return { ok: true };
    if (method === "board.list") return { runs: [roster(cursor)] };
    return repair.promise;
  });
  const announce = vi.fn();
  const unsubscribe = subscribeCache(address, announce);
  try {
    await expect(markSeen("run-1", "agent-1", 1, 11, "thread-1", "dev-1")).resolves.toBe(true);
    await vi.waitFor(() => expect(call.mock.calls.filter(([method]) => method === "agent.list")).toHaveLength(1));
    expect((await readCached(address)).value.agents[0].read_through_sequence).toBe(11);
    expect(announce).toHaveBeenCalledTimes(1);
    cursor = 12;
    await expect(markSeen("run-1", "agent-1", 1, 12, "thread-1", "dev-1")).resolves.toBe(true);
    expect((await readCached(address)).value.agents[0].read_through_sequence).toBe(12);
    expect(announce).toHaveBeenCalledTimes(2);
    expect(call.mock.calls.filter(([method]) => method === "entity.seen")).toHaveLength(2);
    expect(call.mock.calls.filter(([method]) => method === "board.list")).toHaveLength(2);
  } finally {
    repair.resolve({ entity_id: "run-1", pinned_agent_id: "agent-1", agents: roster(12).agents });
    await vi.waitFor(async () => expect((await readCached({ ...address, kind: "project-agents" }))?.value?.agents[0].read_through_sequence).toBe(12));
    unsubscribe();
  }
});

it.each(["older-first", "newer-first"])("keeps a newer markSeen row and feed cursor across a competing read repair (%s)", async (order) => {
  const { refreshReadState } = await import("../src/core/readStateRepair.js");
  const feedAddress = { ...address, entityId: "", kind: "feed" };
  await writeCached(address, roster(10));
  await writeCached(feedAddress, { runs: [roster(10)] });
  const older = deferred();
  const newer = deferred();
  const oldCall = vi.fn(() => older.promise);
  const first = refreshReadState({ deviceId: "dev-1", call: oldCall, active: () => true, session: {}, requestScope: {} });
  await vi.waitFor(() => expect(oldCall).toHaveBeenCalled());
  call.mockImplementation(async (method) => method === "entity.seen" ? { ok: true } : newer.promise);
  const second = markSeen("run-1", "agent-1", 1, 12, "thread-1", "dev-1");
  await vi.waitFor(() => expect(call.mock.calls.filter(([method]) => method === "board.list")).toHaveLength(1));
  if (order === "older-first") {
    older.resolve({ runs: [roster(11)] });
    await first;
    newer.resolve({ runs: [roster(12)] });
  } else {
    newer.resolve({ runs: [roster(12)] });
    await second;
    await vi.waitFor(async () => expect((await readCached(feedAddress)).value.runs[0].agents[0].read_through_sequence).toBe(12));
    older.resolve({ runs: [roster(11)] });
  }
  await Promise.all([first, second]);
  expect((await readCached(address)).value.agents[0].read_through_sequence).toBe(12);
  await vi.waitFor(async () => expect((await readCached(feedAddress)).value.runs[0].agents[0].read_through_sequence).toBe(12));
});

it("repairs a legacy feed-only owner after markSeen without creating a standalone row", async () => {
  const feedAddress = { ...address, entityId: "", kind: "feed" };
  await writeCached(feedAddress, { runs: [roster(10)] });
  call.mockImplementation(async (method) => method === "entity.seen" ? { ok: true } : { runs: [roster(12)] });
  expect(await markSeen("run-1", "agent-1", 1, 12, "thread-1", "dev-1")).toBe(true);
  expect(call.mock.calls.map(([method]) => method)).toEqual(["entity.seen", "board.list"]);
  await vi.waitFor(async () => expect((await readCached(feedAddress)).value.runs[0].agents[0].unread_count).toBe(0));
  expect((await readCached(address))?.value).toBeFalsy();
});

it("keeps a viewport read from invalidating the device's pending visible recovery", async () => {
  const { trackVisibleRead } = await import("../src/core/visibleReadPriority.js");
  activeContext = { session: {}, adapter: {}, active: () => true };
  const first = deferred(), second = deferred();
  trackVisibleRead(activeContext.adapter, first.promise);
  trackVisibleRead({}, second.promise);
  const pending = markSeen("run-1", "agent-1", 3, 7, "thread-1", "dev-1");
  expect(call).not.toHaveBeenCalled();
  first.resolve();
  expect(await pending).toBe(true);
  expect(call).toHaveBeenCalledWith("entity.seen", expect.objectContaining({
    thread_id: "thread-1", read_from_sequence: 3, read_through_sequence: 7,
  }));
  second.resolve();
});

it("does not hold a deliberate bulk read or cross greetings with a delayed report", async () => {
  const { trackVisibleRead } = await import("../src/core/visibleReadPriority.js");
  activeContext = { session: {}, adapter: {}, active: () => true };
  const first = deferred();
  trackVisibleRead(activeContext.adapter, first.promise);
  const delayed = markSeen("run-1", "agent-1", 3, 7, "thread-1", "dev-1");
  const direct = markSeen("run-1", "agent-1", null, 8, "thread-1", "dev-1");
  expect(call.mock.calls.map(([, params]) => params.read_through_sequence)).toEqual([8]);
  activeContext.adapter = {};
  first.resolve();
  expect(await delayed).toBe(false);
  await direct;
});

it.each(["timeout", "pagehide", "hidden", "offline", "freeze"])("flushes a bounded viewport read on %s even if a visible reply stalls", async (reason) => {
  const { trackVisibleRead } = await import("../src/core/visibleReadPriority.js");
  activeContext = { session: {}, adapter: {}, active: () => true };
  const stalled = deferred(), reply = deferred();
  call.mockReturnValueOnce(reply.promise);
  trackVisibleRead(activeContext.adapter, stalled.promise);
  vi.useFakeTimers();
  try {
    const delayed = markSeen("run-1", "agent-1", 3, 7, "thread-1", "dev-1");
    expect(call).not.toHaveBeenCalled();
    if (reason === "timeout") await vi.advanceTimersByTimeAsync(500);
    else if (reason === "hidden") {
      const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      document.dispatchEvent(new Event("visibilitychange"));
      hidden.mockRestore();
    } else if (reason === "freeze") document.dispatchEvent(new Event("freeze"));
    else window.dispatchEvent(new Event(reason));
    await Promise.resolve();
    expect(call.mock.calls[0][0]).toBe("entity.seen");
    vi.useRealTimers();
    reply.resolve({ ok: true });
    expect(await delayed).toBe(true);
  } finally { vi.useRealTimers(); stalled.resolve(); reply.resolve(); }
});

it.each(["same", "different bridge", "retired"])("handles disconnect before dispatch and a %s return", async (kind) => {
  const { trackVisibleRead } = await import("../src/core/visibleReadPriority.js");
  const stalled = deferred();
  const device = activeContext = { session: {}, adapter: {}, active: () => true, accountActive: () => true,
    greeting: { epoch: "one", current: () => true } };
  trackVisibleRead(device.adapter, stalled.promise);
  const delayed = markSeen("run-1", "agent-1", 3, 7, "thread-1", "dev-1");
  Object.assign(device, { session: null, offline: true, greeting: null });
  stalled.resolve();
  await vi.waitFor(() => expect(listeners.size).toBe(1));
  expect(call).not.toHaveBeenCalled();
  if (kind === "retired") activeContext = null;
  Object.assign(device, { session: {}, offline: false, adapter: {},
    greeting: { epoch: kind === "same" ? "one" : "two", current: () => true } });
  for (const fn of listeners) fn();
  expect(await delayed).toBe(kind === "same");
  expect(listeners.size).toBe(0);
  const reports = call.mock.calls.filter(([method]) => method === "entity.seen");
  expect(reports).toHaveLength(kind === "same" ? 1 : 0);
  if (reports.length) expect(reports[0][1]).toMatchObject({ thread_id: "thread-1", read_from_sequence: 3, read_through_sequence: 7 });
});
