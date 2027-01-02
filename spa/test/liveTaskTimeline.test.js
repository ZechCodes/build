import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { createLiveTaskTimeline } from "../src/core/liveTaskTimeline.js";
import { deleteCached, readCached, writeCached } from "../src/core/localCache.js";
import { refreshScopedTaskBody } from "../src/core/scopedTaskBody.js";
import { createScopedTaskSyncCache } from "../src/core/scopedTaskSyncCache.js";
import { readTaskTimelineV2, taskHistoryCursorRefusal, taskHistoryV2 } from "../src/core/taskHistoryV2.js";
import { keepTaskTimelineAnchor, prependTaskTimeline, requestTaskDetail } from "../src/core/taskTimelinePages.js";
import { taskAddress } from "../src/core/trackerCache.js";

const { deviceSession, capabilities } = vi.hoisted(() => ({
  deviceSession: vi.fn(),
  capabilities: { tasks: { timelinePaged: true, secretAttachments: false, detailV2: true } },
}));
vi.mock("../src/core/deviceReconnect.js", () => ({ deviceSession }));
vi.mock("../src/core/changeEvents.js", () => ({ bridgeCapabilities: () => capabilities }));

const rows = (first, last) => Array.from({ length: last - first + 1 }, (_, i) => ({
  type: "comment", id: `tc-${first + i}`, body: `Comment ${first + i}`,
  created_at: new Date(Date.UTC(2027, 0, 1, 0, first + i)).toISOString(),
}));

it.each([false, true])("refreshes a shifted task head and keeps the connected history (widened %s)", async (widened) => {
  const state = { deviceId: "dev", projectId: "project", taskId: "task" };
  const address = taskAddress(state.deviceId, state.projectId, state.taskId);
  const task = { id: state.taskId };
  const before = widened ? 84 : 50;
  const first = widened ? 25 : 1;
  const resource = "/v2/tasks/task/timeline?include=task";
  const older = widened ? "before-25" : null;
  await writeCached(address, { task, timeline: rows(first, before), has_more: widened, next_cursor: older, timeline_incarnation: "one" });

  let event;
  let head = before;
  const request = vi.fn(async (path, method) => {
    if (method === "PUT") { event = { type: "changed", resource, subscription: path.split("/").at(-1) }; return { read: resource }; }
    if (method === "DELETE") return null;
    return { task, items: rows(head - 49, head), sync_cursor: `c${head}`, has_more: head > 50,
      next_cursor: head > 50 ? `before-${head - 49}` : null, timeline_incarnation: "one" };
  });
  let notify;
  deviceSession.mockReturnValue({ onPush: (fn) => { notify = fn; return () => {}; },
    watchStream: { binding: "one", databaseId: "db", carriedData: true, request } });
  const view = createLiveTaskTimeline(state, vi.fn());
  try {
    view.start();
    await vi.waitFor(() => expect(view.active()).toBe(true));
    head += 1;
    await notify(event);
    const saved = (await readCached(address)).value;
    expect(saved.timeline.map((row) => row.id)).toEqual(rows(first, head).map((row) => row.id));
    expect(saved).toMatchObject({ has_more: widened, next_cursor: older, liveTaskTimeline: { cursor: `c${head}` } });
    expect(request.mock.calls.filter(([, method]) => method === "GET")).toHaveLength(2);
  } finally {
    view.dispose();
    await deleteCached([address]);
    deviceSession.mockReset();
  }
});

it("stores the newest-first v2 head and its history cursor while applying a carried change", async () => {
  const state = { deviceId: "dev", projectId: "project", taskId: "task-v2" };
  const task = { id: state.taskId };
  const address = taskAddress(state.deviceId, state.projectId, state.taskId);
  const resource = "/v2/tasks/task-v2/timeline?include=task";
  let subscription;
  let notify;
  const request = vi.fn(async (path, method) => {
    if (method === "PUT") { subscription = path.split("/").at(-1); return { read: resource }; }
    if (method === "DELETE") return null;
    return { task, items: rows(2, 3).toReversed(), timeline_order: "newest_first",
      sync_cursor: "s1", has_more: true, next_cursor: "history-2", timeline_incarnation: "one" };
  });
  deviceSession.mockReturnValue({ onPush: (fn) => { notify = fn; return () => {}; },
    watchStream: { binding: "one", databaseId: "db", carriedData: true, request } });
  const view = createLiveTaskTimeline(state, vi.fn());
  try {
    view.start();
    await vi.waitFor(() => expect(view.active()).toBe(true));
    await notify({ type: "changed", resource, subscription, before: "s1", after: "s2",
      data: { task, items: [{ ...rows(3, 3)[0], body: "Edited" }], removed: [] } });
    expect((await readCached(address)).value).toMatchObject({
      timeline: [rows(2, 2)[0], { id: "tc-3", body: "Edited" }],
      has_more: true, next_cursor: "v2:history-2", liveTaskTimeline: { cursor: "s2" },
    });
    expect(request.mock.calls.filter(([, method]) => method === "GET")).toHaveLength(1);
  } finally {
    view.dispose();
    await deleteCached([address]);
    deviceSession.mockReset();
  }
});

function timelinePage(task, timeline, next_cursor, sync_cursor) {
  return { task, items: timeline.toReversed(), has_more: Boolean(next_cursor), next_cursor, sync_cursor,
    timeline_order: "newest_first", timeline_incarnation: "one" };
}

function watchTask(taskId, fetchHead) {
  const state = { deviceId: "dev", projectId: "project", taskId };
  const address = taskAddress(state.deviceId, state.projectId, taskId);
  const resource = `/v2/tasks/${taskId}/timeline?include=task`;
  const read = async () => (await readCached(address))?.value;
  let subscription;
  let notify;
  deviceSession.mockReturnValue({ onPush: (fn) => { notify = fn; return () => {}; }, watchStream: {
    binding: "one", databaseId: "db", carriedData: true,
    request: async (path, method) => {
      if (method === "PUT") { subscription = path.split("/").at(-1); return { read: resource }; }
      if (method === "GET") return fetchHead();
      return null;
    },
  } });
  const view = createLiveTaskTimeline(state, vi.fn());
  const scoped = createScopedTaskSyncCache({ ...state, scope: { kind: "task", task_id: taskId }, bridgeIdentity: "db" });
  const publish = async (revision, row) => scoped.publish({
    response: { incarnation: "one", cursor: `journal-${revision}`, watermark: revision, head: revision },
    snapshot: true, expectedCursor: (await scoped.readCursor())?.cursor, capture: await scoped.capture(),
    records: [{ kind: "task_head", key: taskId, revision, row, member: true }],
  });
  return { ...state, address, read, view, publish,
    active: () => vi.waitFor(() => expect(view.active()).toBe(true)),
    notify: (data) => notify({ type: "changed", resource, subscription, ...data }),
    async close() { view.dispose(); await deleteCached([address]); deviceSession.mockReset(); },
  };
}

it.each([[false, true], [true, false]])("pages an idle task after scoped-first %s with secret reads %s", async (scopedFirst, secrets) => {
  capabilities.tasks.secretAttachments = secrets;
  const task = { id: `idle-${scopedFirst}`, project_id: "project", watched: false };
  const newest = rows(71, 120);
  const live = watchTask(task.id, () => timelinePage(task, newest, "public-71", "head"));
  const scope = () => live.publish("1", { task, timeline: newest, has_more: true, next_cursor: "legacy-71" });
  const callRpc = vi.fn(async (method, params) => {
    const request = taskHistoryV2(method, params, {}, () => true);
    if (!request) throw taskHistoryCursorRefusal();
    expect(new URL(request.route.path, "https://test.invalid").searchParams.get("include")).toBe("task");
    return request.result(timelinePage(task, rows(21, 70), "public-21"));
  });
  try {
    if (scopedFirst) expect(await scope()).toBe(true);
    live.view.start();
    await live.active();
    if (!scopedFirst) expect(await scope()).toBe(true);
    const before = (await live.read()).next_cursor;
    const result = await requestTaskDetail({ ...live, before, callRpc });
    expect(await prependTaskTimeline(live.address, before, result.answer)).toBe(true);
    const saved = await live.read();
    expect(saved.timeline.map((row) => row.id)).toEqual(rows(21, 120).map((row) => row.id));
    expect(saved).toMatchObject({ has_more: true, next_cursor: "v2:public-21" });
  } finally {
    capabilities.tasks.secretAttachments = false;
    await live.close();
  }
});

it("keeps an in-flight walk stable and admits a backdated comment on a fresh head", async () => {
  const task = { id: "backdated", project_id: "project" };
  const newest = rows(51, 100);
  const backdated = { ...rows(24, 24)[0], id: "backdated-24",
    created_at: "2027-01-01T00:24:30.000Z" };
  let fresh = false;
  const live = watchTask(task.id, () => timelinePage(task, newest, fresh ? "new-bound" : "old-bound", fresh ? "s2" : "s1"));
  try {
    live.view.start();
    await live.active();
    fresh = true;
    await live.notify({ before: "s1", after: "s2", data: { task, items: [], removed: [] } });
    const page = (items, cursor = null) => readTaskTimelineV2(timelinePage(task, items, cursor), task.id);
    expect(await prependTaskTimeline(live.address, "v2:old-bound", page(rows(1, 50)))).toBe(true);
    expect((await live.read()).timeline).toHaveLength(100);

    await live.notify({});
    expect((await live.read()).next_cursor).toBe("v2:new-bound");
    const firstOlder = [backdated, ...rows(25, 50)];
    expect(await keepTaskTimelineAnchor(live.address, backdated.id, page(firstOlder, "new-anchor"))).toBe(true);
    expect(await prependTaskTimeline(live.address, "v2:new-bound", page(firstOlder, "new-24"))).toBe(true);
    expect(await prependTaskTimeline(live.address, "v2:new-24", page(rows(1, 24)))).toBe(true);
    const saved = await live.read();
    expect(saved.timeline.map((row) => row.id))
      .toEqual([...rows(1, 24), backdated, ...rows(25, 100)].map((row) => row.id));
    expect(saved).toMatchObject({ has_more: false, next_cursor: null });
  } finally { await live.close(); }
});

it("keeps the scoped body and revision basis across a late watch GET and summary event", async () => {
  const task = { id: "late-body", project_id: "project", watched: false };
  const first = { ...task, body: "Body one", updated_at: "2027-01-01T12:00:00Z" };
  const summary = { ...task, updated_at: "2027-01-01T13:00:00Z" };
  const current = { ...summary, body: "Body two" };
  const began = Promise.withResolvers(), release = Promise.withResolvers();
  const watchGet = vi.fn()
    .mockImplementationOnce(() => { began.resolve(); return release.promise; })
    .mockResolvedValue(timelinePage(current, rows(1, 1), null, "s2"));
  const live = watchTask(task.id, watchGet);
  try {
    live.view.start();
    await began.promise;
    expect(await live.publish("2", { task: summary, timeline: rows(1, 1), has_more: false })).toBe(true);
    const callRpc = async () => ({ task: current, timeline: rows(1, 1) });
    expect(await refreshScopedTaskBody({ ...live, callRpc })).toBe(true);
    const expected = { task: { body: "Body two" }, sync_body_basis: JSON.stringify(["one", "2", "paged"]) };
    expect(await live.read()).toMatchObject(expected);
    release.resolve(timelinePage(first, rows(1, 1), null, "s1"));
    await live.active();
    expect(await live.read()).toMatchObject(expected);
    await live.notify({ before: "s1", after: "s2", data: { task: summary, items: [], removed: [] } });
    expect(await live.read()).toMatchObject(expected);
  } finally { await live.close(); }
});
