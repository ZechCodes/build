// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

let cache, support, counts, followerModule, projectModule;
const scope = { deviceId: "device-counts", projectId: "project-counts" };
const answer = (total = 42, agents = []) => ({ project_id: scope.projectId, unfinished_open_count: 17,
  watched_unread_total: total, agents, basis: "opaque-basis" });
const put = (result, agentIds = []) => cache.writeCached(counts.taskCountsAddress(scope, agentIds), { generation: 1, result });
const enable = () => support.rememberTaskCountsSupport(scope.deviceId, { tasks: { counts: true } });

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  cache = await import("../src/core/localCache.js");
  support = await import("../src/core/taskCountsSupport.js");
  counts = await import("../src/core/taskAggregateReads.js");
  followerModule = await import("../src/core/taskCountFollower.js");
  projectModule = await import("../src/core/projectTasksUnread.js");
});

// Snoozed items stay out of the badge (#343): the bridge's total is raw, and
// its answer says how much of it each snooze holds back.
describe("snoozed unread", () => {
  const inMs = (ms) => new Date(Date.now() + ms).toISOString();
  const snoozing = (total, entries) => ({ ...answer(total), snoozed_unread: entries });
  const follow = () => {
    const badge = projectModule.followProjectTasksUnread();
    badge.follow(scope.deviceId, scope.projectId);
    return badge;
  };

  it("leaves out what each snooze holds back, whether or not a task is loaded", async () => {
    await enable();
    await put(snoozing(42, [{ until: inMs(3_600_000), unread: 5 }, { until: null, unread: 7 }]));
    const badge = follow();
    try { await vi.waitFor(() => expect(badge.count()).toBe(30)); } finally { badge.dispose(); }
  });

  it("counts a snooze's unread again at its end, with nothing written", async () => {
    await enable();
    await put(snoozing(42, [{ until: inMs(400), unread: 5 }, { until: null, unread: 7 }]));
    const badge = follow();
    try {
      await vi.waitFor(() => expect(badge.count()).toBe(30));
      await vi.waitFor(() => expect(badge.count()).toBe(35), { timeout: 3000 });
    } finally { badge.dispose(); }
  });

  it("falls back to the cached snoozed tasks where the bridge does not say", async () => {
    const tracker = await import("../src/core/trackerCache.js");
    await tracker.writeTasksRecord(scope.deviceId, scope.projectId, tracker.tasksRecord([
      { id: "asleep", state: "open", status: "ready", watched: true, unread_count: 4, snooze: { until: null } },
      { id: "asleep-done", state: "open", status: "done", watched: true, unread_count: 9, snooze: { until: null } },
      { id: "awake", state: "open", status: "ready", watched: true, unread_count: 2 },
    ]));
    await enable();
    await put(answer(42));
    const badge = follow();
    try { await vi.waitFor(() => expect(badge.count()).toBe(38)); } finally { badge.dispose(); }
  });

  it.each([
    ["an unreadable end", [{ until: "soon", unread: 1 }]],
    ["a missing end", [{ unread: 1 }]],
    ["a negative count", [{ until: null, unread: -1 }]],
    ["something other than a list", {}],
  ])("refuses an answer with %s and keeps the cached one", async (_name, entries) => {
    await put(answer(9));
    const reader = counts.createTaskAggregateReader({ scope, capabilities: () => ({ counts: true }),
      sessionOf: () => "session", callRpc: async () => snoozing(42, entries) });
    try {
      await expect(reader.refresh()).rejects.toThrow("Expected snoozed unread by snooze end");
      expect((await counts.readTaskCounts(scope)).watched_unread_total).toBe(9);
    } finally { reader.dispose(); }
  });
});
