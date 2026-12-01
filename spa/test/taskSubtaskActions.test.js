/** @vitest-environment jsdom */
// A refused placement (#1228) puts back only the field it changed, on the
// child's row as the lists hold it when the refusal comes, and only where
// that row still holds this placement's value: a pull that landed meanwhile
// and a later placement that the bridge accepted both stand.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

vi.mock("../src/core/changeEvents.js", async (original) => ({
  ...(await original()),
  bridgeCapabilities: () => ({ tasks: { subtasks: true, listSubtasks: true } }),
}));
vi.mock("../src/core/deviceContexts.js", async (original) => ({
  ...(await original()),
  contextFor: () => ({ deviceId: "dev-1" }),
  whenGreeted: async (_context, dispatch) => ({ sent: dispatch(() => true), stands: () => true }),
}));

import { columns, task as wireTask } from "./trackerWireFixture.js";

const task = (over = {}) => wireTask({ project_id: "proj-1", ...over });
const parent = task({ id: "p-1", number: 1, title: "The ask" });
const sibling = task({ id: "c-2", number: 2, title: "First piece", links: { parent_task_id: "p-1" } });
const child = task({ id: "c-3", number: 3, title: "Second piece", links: { parent_task_id: "p-1" } });
const childParams = { project_id: "proj-1", parent_task_id: "p-1" };

let cache, trackerCache, summary, createSubtaskActions;
const flush = async () => {
  for (let i = 0; i < 30; i++) await new Promise((done) => setTimeout(done, 0));
};
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const wholeAddress = () => trackerCache.tasksAddress("dev-1", "proj-1");
const scopedAddress = () => trackerCache.tasksQueryAddress("dev-1", "proj-1", childParams);
const rowIn = async (address, id) => (await cache.readCached(address))?.value?.tasks.find((row) => row.id === id);
const summaryRow = async (id) => (await cache.readCached(summary.summaryAddress({ deviceId: "dev-1", projectId: "proj-1" }, id)))?.value?.task;

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  cache = await import("../src/core/localCache.js");
  trackerCache = await import("../src/core/trackerCache.js");
  summary = await import("../src/core/taskSummaryCache.js");
  ({ createSubtaskActions } = await import("../src/core/taskSubtaskActions.js"));
  await cache.writeCached(wholeAddress(), trackerCache.tasksRecord([parent, sibling, child], columns(), 100));
  await cache.writeCached(scopedAddress(), trackerCache.tasksRecord([sibling, child], columns(), 100));
});

describe("a refused placement", () => {
  it("keeps a pull that landed between its write and the refusal", async () => {
    const answer = deferred();
    const actions = createSubtaskActions({ deviceId: "dev-1", projectId: "proj-1", parentId: "p-1", call: () => answer.promise });
    const placing = actions.place("c-3", "later").catch((error) => error);
    await flush();
    expect((await rowIn(scopedAddress(), "c-3")).later).toBe(true);
    const renamed = { ...sibling, title: "First piece, renamed" };
    const pulled = { ...(await rowIn(scopedAddress(), "c-3")), title: "Second piece, renamed" };
    await cache.writeCached(scopedAddress(), trackerCache.tasksRecord([renamed, pulled], columns(), 10_000_000_000_000));
    await cache.writeCached(wholeAddress(), trackerCache.tasksRecord([parent, renamed, pulled], columns(), 10_000_000_000_000));
    answer.reject(new Error("no such task"));
    expect((await placing).message).toBe("no such task");
    for (const address of [scopedAddress(), wholeAddress()]) {
      expect((await rowIn(address, "c-2")).title).toBe("First piece, renamed");
      expect((await rowIn(address, "c-3")).title).toBe("Second piece, renamed");
      expect((await rowIn(address, "c-3")).later).toBe(false);
    }
  });

  it("does not undo a later placement of the same child that the bridge accepted", async () => {
    const first = deferred();
    const answers = [first.promise, Promise.resolve({})];
    const actions = createSubtaskActions({ deviceId: "dev-1", projectId: "proj-1", parentId: "p-1", call: () => answers.shift() });
    const marking = actions.place("c-3", "later").catch((error) => error);
    await flush();
    await actions.place("c-3", "detach");
    first.reject(new Error("refused"));
    expect((await marking).message).toBe("refused");
    for (const address of [scopedAddress(), wholeAddress()]) {
      const row = await rowIn(address, "c-3");
      expect(row.links.parent_task_id).toBeNull();
      expect(row.later).toBe(false);
    }
    // The shared summary keeps the parent link (it has no `later` field).
    expect((await summaryRow("c-3")).links.parent_task_id).toBeNull();
  });

  it("puts nothing back where the child's row is gone", async () => {
    const answer = deferred();
    const actions = createSubtaskActions({ deviceId: "dev-1", projectId: "proj-1", parentId: "p-1", call: () => answer.promise });
    await cache.writeCached(scopedAddress(), trackerCache.tasksRecord([sibling, { ...child, later: true }], columns(), 100));
    const promoting = actions.place("c-3", "promote").catch((error) => error);
    await flush();
    const address = summary.summaryAddress({ deviceId: "dev-1", projectId: "proj-1" }, "c-3");
    await cache.mergeCachedRecordsTogether([address], () => [cache.DELETE_CACHED_RECORD]);
    await cache.writeCached(scopedAddress(), trackerCache.tasksRecord([sibling], columns(), 10_000_000_000_000));
    const scopedBefore = await cache.readCached(scopedAddress());
    answer.reject(new Error("refused"));
    expect((await promoting).message).toBe("refused");
    expect(await summaryRow("c-3")).toBeUndefined();
    expect(await cache.readCached(scopedAddress())).toEqual(scopedBefore);
  });
});
