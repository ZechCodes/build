import { beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { capabilitiesOf } from "../src/core/bridgeApi/v1/index.js";

const address = { deviceId: "d", entityId: "p", kind: "tracker-task", sub: "t" };
const reader = { agent_id: "a", name: "Test", read_at: "2026-12-26T17:30:00Z" };
const comment = (id) => ({ id, type: "comment", readers: [{ agent_id: "a", name: "Original" }] });
const task = { id: "t", project_id: "p", unread_count: 2, updated_at: "2026-12-26T17:25:00Z" };
const batch = { task_id: "t", reader, comment_ids: ["1", "2", "old"] };

beforeEach(() => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
});

it("accepts comment receipts only on a capable opening", () => {
  expect(capabilitiesOf({ api_version: "3.79.0", capabilities: [] }).tasks.commentReads).toBe(false);
  expect(capabilitiesOf({ api_version: "3.79.0", capabilities: ["tasks.commentReads"] }).tasks.commentReads).toBe(true);
});

it("updates the cached head and anchors once without touching task facts or legacy rows", async () => {
  const { applyCommentReads } = await import("../src/core/commentReadCache.js");
  const { writeCached, readCached } = await import("../src/core/localCache.js");
  const old = { type: "comment", id: "old" };
  await writeCached(address, { task, timeline: [comment("1"), old], timeline_anchor_pages: {
    "2": { timeline: [{ ...comment("2"), readers: [] }] },
  } });
  await applyCommentReads("d", "p", [batch]);
  const first = await readCached(address);
  expect(first.value.task).toEqual(task);
  expect(first.value.timeline[0].readers).toEqual([{ ...reader, name: "Original" }]);
  expect(first.value.timeline[1]).toEqual(old);
  expect(first.value.timeline_anchor_pages["2"].timeline[0].readers).toEqual([reader]);
  await applyCommentReads("d", "p", [batch]);
  expect(await readCached(address)).toEqual(first);
});

it("a delayed task response cannot erase a first read, a late reader or cross a store reset", async () => {
  const { mergeTaskTimeline } = await import("../src/core/taskTimelineWindow.js");
  const late = { ...reader, agent_id: "b" };
  const held = { timeline_incarnation: "one", task, timeline: [{ ...comment("1"), readers: [reader, late] }] };
  const stale = { task, timeline: [comment("1")] };
  expect(mergeTaskTimeline(held, stale).timeline[0].readers).toEqual([{ ...reader, name: "Original" }, late]);
  expect(mergeTaskTimeline(held, { ...stale, timeline_incarnation: "two" }).timeline).toEqual(stale.timeline);
});

it("hides cached receipts after a downgrade without changing a different device", async () => {
  const { rememberCommentReadSupport } = await import("../src/core/commentReadCache.js");
  const { writeCached } = await import("../src/core/localCache.js");
  const { readTaskRecord } = await import("../src/core/trackerCache.js");
  await writeCached(address, { task, timeline: [comment("1")] });
  await rememberCommentReadSupport("other", { tasks: {} }, () => true);
  expect((await readTaskRecord("d", "p", "t")).timeline[0].readers).toBeDefined();
  await rememberCommentReadSupport("d", { tasks: {} }, () => true);
  expect((await readTaskRecord("d", "p", "t")).timeline[0].readers).toBeUndefined();
});
