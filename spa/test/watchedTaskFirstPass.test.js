// #2033: grouping background updates never keeps a project from its first answer.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const reads = [];
let announce;
vi.mock("../src/core/feedCacheReader.js", () => ({ createFeedCacheReader: () => ({
  refresh: () => new Promise((resolve) => reads.push(() => resolve({ view: { projects: [], workspaces: [], items: [] }, namesMakers: true }))),
}) }));
vi.mock("../src/core/projectRosterFeed.js", async (original) => ({ ...await original(), projectRosterRows: () => [], projectCoordinatorAgent: () => null }));
vi.mock("../src/core/needsYouRule.js", async (original) => ({ ...await original(), needsYouRuleAddress: () => ({ kind: "rule" }), readNeedsYouRule: async () => false }));
vi.mock("../src/core/taskReviewSupport.js", async (original) => ({ ...await original(), reviewSupportAddress: () => ({ kind: "support" }), readReviewSupport: async () => ({}) }));
vi.mock("../src/core/localCache.js", async (original) => ({ ...await original(), subscribeCache: (address, listener) => {
  if (!address.kind) announce = listener;
  return () => {};
} }));

const { createWatchedTaskDependencies } = await import("../src/core/watchedTaskDependencies.js");
const settled = () => vi.advanceTimersByTimeAsync(0);
/** Answer every read that is out, and those that follow without a wait. */
async function answer() {
  await settled();
  for (let one = reads.shift(); one; one = reads.shift()) { one(); await settled(); }
}

let dependencies;
beforeEach(() => {
  vi.useFakeTimers();
  reads.length = 0;
  dependencies = createWatchedTaskDependencies("device");
});
afterEach(() => { dependencies.dispose(); vi.useRealTimers(); });

it("reads again at once for a project that has no answer yet, in the middle of a burst", async () => {
  dependencies.subscribe({ id: "shown" }, () => {});
  await answer();
  for (let push = 0; push < 5; push += 1) announce({ kind: "row" });
  await answer();
  // Everyone has an answer, so this one waits its turn.
  announce({ kind: "row" });
  await settled();
  expect(reads).toHaveLength(0);

  const first = vi.fn();
  dependencies.subscribe({ id: "new" }, first);
  await settled();
  announce({}); // the whole device was written over: the read under way is void
  await answer();
  expect(first).toHaveBeenCalledTimes(1);
});
