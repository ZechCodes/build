import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { createLiveTaskTimeline } from "../src/core/liveTaskTimeline.js";
import { deleteCached, readCached, writeCached } from "../src/core/localCache.js";
import { taskAddress } from "../src/core/trackerCache.js";

const { deviceSession } = vi.hoisted(() => ({ deviceSession: vi.fn() }));
vi.mock("../src/core/deviceReconnect.js", () => ({ deviceSession }));

const rows = (first, last) => Array.from({ length: last - first + 1 }, (_, i) => ({
  type: "comment", id: `tc-${first + i}`, body: `Comment ${first + i}`,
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
