// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { gitFact, gitLog, gitStat, gitStatus, oldHead, pushedHead } from "./fixtures/gitPush.js";
const fake = vi.hoisted(() => ({ lazy: false, greeted: new Set(), watchers: [], context: null }));
vi.mock("../src/core/deviceContexts.js", async (original) => ({
  ...await original(), contextFor: () => fake.context,
}));
vi.mock("../src/core/scopedSyncRuntime.js", async (original) => ({ ...await original(), lazyViewReadsEnabled: () => fake.lazy }));
vi.mock("../src/core/changeEvents.js", async (original) => ({ ...await original(),
  bridgeCapabilities: () => ({ changes: { filesHints: true, projectSources: true }, bodies: {}, diffs: {} }),
  onBridgeGreeted: (listener) => { fake.greeted.add(listener); return () => fake.greeted.delete(listener); },
  watchChanges: (options) => {
    const held = { ...options, disposed: false }; fake.watchers.push(held);
    return { dispose: () => { held.disposed = true; } };
  },
}));
let pane, host;
beforeEach(async () => {
  vi.resetModules(); fake.lazy = false; fake.greeted.clear(); fake.watchers = []; fake.context = null;
  globalThis.indexedDB = new IDBFactory(); globalThis.IDBKeyRange = IDBKeyRange;
  host = document.createElement("div"); document.body.appendChild(host);
});
afterEach(() => { pane?.dispose(); pane = null; host.remove(); vi.restoreAllMocks(); });

it("acquires and releases a visible Git watcher when a cached mount changes sync ownership after greeting", async () => {
  const deviceId = "git-late-greeting";
  const { writeCached } = await import("../src/core/localCache.js");
  const { scopeFor } = await import("../src/core/cacheScope.js");
  const status = { branch: "dev", status_key: "held", files: [], stat: { files_changed: 0, insertions: 0, deletions: 0 } };
  await writeCached({ deviceId, entityId: "run-1", kind: "status" }, status);
  await writeCached({ deviceId, entityId: "run-1", kind: "log" }, { commits: [], more: false });
  const { mountGitPane } = await import("../src/core/gitPane.js");
  pane = mountGitPane(host, { scope: { run_id: "run-1" }, cacheScope: scopeFor(deviceId),
    callRpc: async (method) => method === "git.status" ? status : { commits: [], more: false } });
  await vi.waitFor(() => expect(host.querySelector(".csinput")).not.toBeNull());
  expect(fake.watchers.filter((watcher) => !watcher.disposed && watcher.kinds?.includes("git"))).toHaveLength(0);
  fake.lazy = true;
  for (const listener of fake.greeted) listener(deviceId);
  const watching = fake.watchers.find((watcher) => !watcher.disposed && watcher.kinds?.includes("git"));
  expect(watching?.kinds).toContain("files.hints");
  fake.lazy = false;
  for (const listener of fake.greeted) listener(deviceId);
  expect(watching.disposed).toBe(true);
});

async function mountPushReader(scope = { run_id: "run-1" }, options = {}) {
  fake.lazy = true;
  const deviceId = "git-carried";
  const { directoryCacheId } = await import("../src/core/directoryScope.js");
  const cache = await import("../src/core/localCache.js");
  const { readCached, writeCached } = cache;
  const { scopeFor } = await import("../src/core/cacheScope.js");
  const { mountGitPane } = await import("../src/core/gitPane.js");
  const entityId = directoryCacheId(scope);
  const address = (kind) => ({ deviceId, entityId, kind });
  await writeCached(address("status"), gitStatus(oldHead));
  await writeCached(address("log"), gitLog(oldHead));
  if (scope.source_id) {
    await writeCached({ deviceId, entityId: "", kind: "projects" }, [
      { project_id: scope.project_id, sources: [{ id: scope.source_id, path: scope.source_path, is_git: true }] },
    ]);
  }
  const held = Promise.withResolvers();
  const requested = Promise.withResolvers();
  const call = vi.fn(async (method) => {
    if (method === "git.status" && !call.mock.calls.slice(0, -1).some(([name]) => name === method)) {
      requested.resolve();
      return held.promise;
    }
    if (method === "git.status") return options.readStatus?.() ?? gitStatus(oldHead);
    if (method === "git.log") return options.readLog?.() ?? gitLog(oldHead);
    if (method === "git.unpushed") return options.readUnpushed?.() ?? { base: { kind: "empty" }, published: false,
      diff_key: "fetched", stat: gitStat, files: [], file_edited_at: {} };
    if (method === "run.diff") return { diff_key: "fetched-diff", files: [], stat: gitStat, commentable: false };
    return {};
  });
  const cacheScope = scopeFor(deviceId);
  fake.context = { deviceId, cacheScope, rpc: call, session: {}, active: () => true };
  let review;
  if (options.review) {
    const { createReviewPlug } = await import("../src/core/changesReview.js");
    await writeCached(address("diff"), { diff_key: "held-diff", files: [], stat: gitStat, commentable: false });
    review = { ...createReviewPlug({ cacheScope, cacheEntity: entityId, fetchDiff: () => call("run.diff") }), getBase: () => "dev" };
  }
  const writer = await import("../src/core/directoryGitCache.js");
  const statusWrites = vi.spyOn(writer, "writeDirectoryGit");
  pane = mountGitPane(options.host ?? host, { scope, cacheScope, callRpc: call, review });
  await requested.promise;
  const watcher = fake.watchers.findLast((entry) => entry.kinds.includes("git"));
  const methods = () => call.mock.calls.map(([method]) => method).filter((method) =>
    ["git.status", "git.log", "git.unpushed", "run.diff"].includes(method));
  const releaseOldStatus = async () => {
    held.resolve(gitStatus(oldHead));
    const oldWrite = () => statusWrites.mock.calls.findIndex(([key, value]) =>
      key.kind === "status" && value.head === oldHead);
    await vi.waitFor(() => expect(oldWrite()).toBeGreaterThanOrEqual(0));
    await statusWrites.mock.results[oldWrite()].value;
  };
  const { project_id, source_id, source_path } = scope;
  const item = (git) => source_id
    ? { entity_id: "project-source:opaque", project_source: { project_id, source_id, source_path }, git }
    : { entity_id: entityId, git };
  return { watcher, held, methods, address, readCached, writeCached, item, cache, releaseOldStatus };
}

it.each([
  ["run", { run_id: "run-1" }],
  ["exact source", { project_id: "p1", source_id: "s1", source_path: "/repo/a" }],
])("publishes complete Git push metadata for a mounted %s while an older pull is held", async (_name, scope) => {
  const review = Boolean(scope.run_id);
  const { watcher, held, methods, address, readCached, item, releaseOldStatus } = await mountPushReader(scope, {
    review, readStatus: () => gitStatus(pushedHead), readLog: () => gitLog(pushedHead),
  });
  try {
    await watcher.onChanges([item(gitFact(pushedHead))], () => true);
    expect((await readCached(address("status"))).value.head).toBe(pushedHead);
    expect((await readCached(address("log"))).value.newest).toBe(pushedHead);
    expect((await readCached(address("unpushed"))).value.diff_key).toBe("fetched");
    if (review) await vi.waitFor(async () => expect((await readCached(address("diff"))).value.diff_key).toBe("fetched-diff"));
    expect(methods().sort()).toEqual(["git.status", "git.unpushed", ...(review ? ["run.diff"] : [])]);
    await releaseOldStatus();
    expect((await readCached(address("status"))).value.head).toBe(pushedHead);
    expect((await readCached(address("log"))).value.newest).toBe(pushedHead);
    expect(methods().sort()).toEqual(["git.status", "git.unpushed", ...(review ? ["run.diff"] : [])]);
  } finally {
    held.resolve(gitStatus(oldHead));
  }

});

it.each([
  ["partial", () => ({ status_key: pushedHead, head: pushedHead, status: { status_key: pushedHead },
    log: { newest: pushedHead }, unpushed: { diff_key: "summary" } }), () => true],
  ["ambiguous delivery", () => gitFact(pushedHead), () => false],
])("refreshes mounted metadata when a Git push is %s", async (_label, git, coverage) => {
  const { watcher, held, methods, address, readCached, item, releaseOldStatus } = await mountPushReader();
  try {
    await watcher.onChanges([item(git())], coverage);
    await releaseOldStatus();
    expect(methods().slice(1).sort()).toEqual(["git.log", "git.status", "git.unpushed"]);
    expect((await readCached(address("status"))).value.head).toBe(oldHead);
    expect((await readCached(address("log"))).value.newest).toBe(oldHead);
  } finally {
    held.resolve(gitStatus(oldHead));
  }
});

it("retains a cache write that overtakes an admitted Git push", async () => {
  const newerHead = "c".repeat(40);
  const { watcher, held, address, readCached, writeCached, item, cache } = await mountPushReader(undefined, {
    readStatus: () => ({ unchanged: true }), readLog: () => gitLog(newerHead),
  });
  const entered = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const merge = cache.mergeCachedRecordsTogether;
  vi.spyOn(cache, "mergeCachedRecordsTogether").mockImplementation(async (addresses, ...args) => {
    if (addresses.some((key) => key.kind === "refs")) {
      entered.resolve();
      await proceed.promise;
    }
    return merge(addresses, ...args);
  });
  const delivery = watcher.onChanges([item(gitFact(pushedHead))], () => true);
  try {
    await entered.promise;
    await writeCached(address("status"), gitStatus(newerHead));
    await writeCached(address("log"), gitLog(newerHead));
    proceed.resolve();
    await delivery;
    expect((await readCached(address("status"))).value.head).toBe(newerHead);
    expect((await readCached(address("log"))).value.newest).toBe(newerHead);
  } finally {
    proceed.resolve();
    held.resolve(gitStatus(oldHead));
  }
});

it("rejects a Git observation for a project source that moved to another path", async () => {
  const scope = { project_id: "p1", source_id: "s1", source_path: "/repo/a" };
  const { watcher, held, address, readCached, writeCached, item } = await mountPushReader(scope);
  try {
    const projects = { ...address("projects"), entityId: "" };
    await writeCached(projects, [{ project_id: "p1", sources: [{ id: "s1", path: "/repo/b" }] }]);
    await watcher.onChanges([item(gitFact(pushedHead))], () => true);
    expect((await readCached(address("status"))).value.head).toBe(oldHead);
    expect((await readCached(address("log"))).value.newest).toBe(oldHead);
    const moved = { ...address("status"), entityId: 'project:["p1","s1","/repo/b"]' };
    expect(await readCached(moved)).toBeUndefined();
  } finally {
    held.resolve(gitStatus(oldHead));
  }
});

it("skips the unpushed metadata request when a full shape is carried", async () => {
  const { watcher, held, methods, address, readCached, item, releaseOldStatus } = await mountPushReader();
  try {
    const git = gitFact(pushedHead);
    git.unpushed = { ...git.unpushed, stat: gitStat, files: [], file_edited_at: {} };
    await watcher.onChanges([item(git)], () => true);
    await releaseOldStatus();
    expect((await readCached(address("unpushed"))).value).toEqual(git.unpushed);
    expect(methods()).toEqual(["git.status"]);
  } finally {
    held.resolve(gitStatus(oldHead));
  }
});

it.each([
  ["status", "log", pushedHead],
  ["log", "status", oldHead],
])("reuses a complete %s while refreshing the partial %s", async (complete, partial, head) => {
  const { watcher, held, methods, item, releaseOldStatus } = await mountPushReader(undefined, {
    readLog: () => gitLog(head),
  });
  try {
    const git = gitFact(head);
    git[partial] = partial === "status" ? { status_key: head } : { newest: head };
    await watcher.onChanges([item(git)], () => true);
    await releaseOldStatus();
    expect(methods().sort()).toEqual([`git.${partial}`, "git.status", "git.unpushed"].sort());
    expect(methods().filter((method) => method === `git.${complete}`)).toHaveLength(complete === "status" ? 1 : 0);
  } finally {
    held.resolve(gitStatus(oldHead));
  }
});

const newestHead = "c".repeat(40);
const unpushed = (diffKey) => ({
  base: { kind: "empty" }, published: false, diff_key: diffKey, stat: gitStat, files: [], file_edited_at: {},
});
const answerFor = (kind, head, key) => kind === "log" ? gitLog(head) : unpushed(key);

function incompleteGit(kind, head, key) {
  const git = gitFact(head);
  if (kind === "log") {
    delete git.log;
    git.unpushed = unpushed(key);
  }
  return git;
}

function holdReads(kind, count) {
  const reads = Array.from({ length: count }, () => ({
    entered: Promise.withResolvers(), answer: Promise.withResolvers(),
  }));
  const pending = [...reads];
  const read = () => {
    const held = pending.shift();
    held.entered.resolve();
    return held.answer.promise;
  };
  return { reads, options: { [kind === "log" ? "readLog" : "readUnpushed"]: read } };
}

it.each([
  ["log", "older first"], ["log", "newer first"],
  ["unpushed", "older first"], ["unpushed", "newer first"],
])("keeps the latest omitted %s when two pushes overlap and reply %s", async (kind, order) => {
  const { reads: [older, newer], options } = holdReads(kind, 2);
  const { watcher, held, address, readCached, item, methods } = await mountPushReader(undefined, options);
  const first = watcher.onChanges([item(incompleteGit(kind, pushedHead, "first"))], () => true);
  let second;
  try {
    await older.entered.promise;
    second = watcher.onChanges([item(incompleteGit(kind, newestHead, "second"))], () => true);
    await newer.entered.promise;
    const replies = [
      [older, first, answerFor(kind, pushedHead, "first")],
      [newer, second, answerFor(kind, newestHead, "second")],
    ];
    if (order === "newer first") replies.reverse();
    for (const [request, delivery, answer] of replies) {
      request.answer.resolve(answer);
      await delivery;
    }
    expect((await readCached(address("status"))).value.head).toBe(newestHead);
    expect((await readCached(address("log"))).value.newest).toBe(newestHead);
    expect((await readCached(address("unpushed"))).value.diff_key).toBe("second");
    expect(methods().filter((method) => method === `git.${kind}`)).toHaveLength(2);
  } finally {
    older.answer.resolve(null);
    newer.answer.resolve(null);
    held.resolve(gitStatus(oldHead));
    await Promise.allSettled([first, second]);
  }
});

it.each(["log", "unpushed"])("preserves a newer independent %s write during recovery", async (kind) => {
  const { reads: [request], options } = holdReads(kind, 1);
  const { watcher, held, address, readCached, writeCached, item } = await mountPushReader(undefined, options);
  const delivery = watcher.onChanges([item(incompleteGit(kind, pushedHead, "first"))], () => true);
  try {
    await request.entered.promise;
    const independent = answerFor(kind, newestHead, "independent");
    await writeCached(address(kind), independent);
    const written = await readCached(address(kind));
    request.answer.resolve(answerFor(kind, pushedHead, "first"));
    await delivery;
    expect(await readCached(address(kind))).toEqual(written);
  } finally {
    request.answer.resolve(null);
    held.resolve(gitStatus(oldHead));
    await delivery;
  }
});

it("supersedes a held fallback with complete Git metadata without an extra read", async () => {
  const { reads: [request], options } = holdReads("log", 1);
  const { watcher, held, address, readCached, item, methods } = await mountPushReader(undefined, options);
  const first = watcher.onChanges([item(incompleteGit("log", pushedHead, "first"))], () => true);
  try {
    await request.entered.promise;
    const git = { ...gitFact(newestHead), unpushed: unpushed("complete") };
    await watcher.onChanges([item(git)], () => true);
    expect(methods()).toEqual(["git.status", "git.log"]);
    request.answer.resolve(gitLog(pushedHead));
    await first;
    expect((await readCached(address("status"))).value.head).toBe(newestHead);
    expect((await readCached(address("log"))).value.newest).toBe(newestHead);
    expect((await readCached(address("unpushed"))).value.diff_key).toBe("complete");
  } finally {
    request.answer.resolve(null);
    held.resolve(gitStatus(oldHead));
    await first;
  }
});

it("keeps the pending read valid when Git changes in another checkout on the same device", async () => {
  const { reads: [request], options } = holdReads("log", 1);
  const first = await mountPushReader(undefined, options);
  const firstPane = pane;
  const secondHost = document.body.appendChild(document.createElement("div"));
  const delivery = first.watcher.onChanges([first.item(incompleteGit("log", pushedHead, "first"))], () => true);
  let second;
  try {
    await request.entered.promise;
    second = await mountPushReader({ run_id: "run-2" }, { host: secondHost });
    const git = { ...gitFact(newestHead), unpushed: unpushed("other") };
    await second.watcher.onChanges([second.item(git)], () => true);
    request.answer.resolve(gitLog(pushedHead));
    await delivery;
    expect((await first.readCached(first.address("log"))).value.newest).toBe(pushedHead);
    expect((await second.readCached(second.address("log"))).value.newest).toBe(newestHead);
  } finally {
    request.answer.resolve(null);
    first.held.resolve(gitStatus(oldHead));
    second?.held.resolve(gitStatus(oldHead));
    await delivery;
    firstPane.dispose();
    pane?.dispose();
    pane = null;
    secondHost.remove();
  }
});
