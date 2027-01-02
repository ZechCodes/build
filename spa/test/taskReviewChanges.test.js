// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const { mountTaskReviewChanges } = await import("../src/core/taskReviewChanges.js");
const { readCached, wipeCache, writeCached } = await import("../src/core/localCache.js");
const uiState = await import("../src/core/localUiState.js");
const watchUiState = vi.spyOn(uiState, "watchUiState");
const { readUiRecord, wipeUiRecords } = await import("../src/core/localUiStore.js");

const snapshot = { id: "snap-1" };
const directory = { id: "repo-a" };
const files = [{ path: "src/a.js", status: "Modified", additions: 1, deletions: 1, content_key: "v1" }];
const patch = "diff --git a/src/a.js b/src/a.js\nindex 111..222 100644\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-old\n+new\n";
const list = { files, stat: { files_changed: 1, insertions: 1, deletions: 1 }, diff_key: "base:head", files_truncated: false };
const waitForFile = (host) => vi.waitFor(() => expect(host.querySelector("[data-review-expand]")).not.toBeNull());
const waitForPatch = (host) => vi.waitFor(() => expect(host.querySelector('tr[data-side="new"]')?.dataset.newLine).toBe("1"));
const viewedAddress = uiState.uiAddress({ deviceId: "dev", entityId: "project", view: "task-review-changes", kind: "review", sub: JSON.stringify(["task", "repo-a"]) });

beforeEach(async () => { await wipeCache(); await wipeUiRecords(); watchUiState.mockClear(); document.body.innerHTML = ""; });

describe("snapshot Changes", () => {
  it("paints a cached project record, then reports a missing source without erasing it", async () => {
    const address = { deviceId: "dev", entityId: "project", kind: "task-review-changes", sub: JSON.stringify(["task", "snap-1", "repo-a"]) };
    await writeCached(address, list);
    const host = document.createElement("div");
    document.body.append(host);
    const callRpc = vi.fn().mockRejectedValue(new Error("Source unavailable"));
    const pane = mountTaskReviewChanges(host, { deviceId: "dev", projectId: "project", taskId: "task", snapshot, directory, callRpc });
    await waitForFile(host);
    await pane.refresh();
    await vi.waitFor(() => {
      expect(host.textContent).toContain("src/a.js");
      expect(host.textContent).toContain("Source unavailable");
    });
    expect(callRpc).toHaveBeenCalledWith("tasks.review.diff", expect.objectContaining({ mode: "changes", patch: false, directory_id: "repo-a" }));
    pane.dispose();
  });

  it("isolates same paths by directory and sends an exact anchored line", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const onComment = vi.fn();
    const onOpenFile = vi.fn();
    const callRpc = vi.fn(async (_method, params) => params.paths ? { ...list, patch } : list);
    const pane = mountTaskReviewChanges(host, { deviceId: "dev", projectId: "project", taskId: "task", snapshot, directory, callRpc, onOpenFile, onComment });
    await waitForFile(host);
    await vi.waitFor(() => expect(host.querySelector('[data-review-comment][data-side="new"]')).not.toBeNull());
    host.querySelector('[data-review-comment][data-side="new"]').click();
    expect(onComment).toHaveBeenCalledWith({ snapshot_id: "snap-1", directory_id: "repo-a", path: "src/a.js", side: "new", line: 1 });
    host.querySelector("[data-open-file]").click();
    expect(onOpenFile).toHaveBeenCalledWith("src/a.js");
    const address = { deviceId: "dev", entityId: "project", kind: "task-review-patch", sub: JSON.stringify(["task", "snap-1", "repo-a", "src/a.js", "old..new"]) };
    expect((await readCached(address)).value.patch).toContain("+new");
    pane.dispose();
  });

  it("announces a capped listing and leaves a late patch in its original directory", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    let answerPatch;
    const pending = new Promise((resolve) => { answerPatch = resolve; });
    const callRpc = vi.fn((_method, params) => params.paths ? pending : Promise.resolve({ ...list, files_truncated: true }));
    const pane = mountTaskReviewChanges(host, { deviceId: "dev", projectId: "project", taskId: "task", snapshot, directory, callRpc });
    await vi.waitFor(() => expect(host.textContent).toContain("first 1,000 changed files"));
    // Join the patch consumer so the negative cache checks run after it finishes.
    const reading = pane.reveal({ path: "src/a.js", side: "new", line: 1 });
    await vi.waitFor(() => expect(callRpc).toHaveBeenCalledWith("tasks.review.diff", expect.objectContaining({ paths: ["src/a.js"] })));
    pane.dispose();
    answerPatch({ ...list, patch });
    await reading;
    const oldAddress = { deviceId: "dev", entityId: "project", kind: "task-review-patch", sub: JSON.stringify(["task", "snap-1", "repo-a", "src/a.js", "old..new"]) };
    const otherAddress = { ...oldAddress, sub: JSON.stringify(["task", "snap-1", "repo-b", "src/a.js", "old..new"]) };
    expect(await readCached(oldAddress)).toBeUndefined();
    expect(await readCached(otherAddress)).toBeUndefined();
  });

  it("keeps a cut patch in body pages and reads the next range on demand", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const first = patch.slice(0, 72);
    const second = patch.slice(72);
    const callRpc = vi.fn(async (_method, params) => {
      if (!params.paths) return list;
      if (!params.range) return { ...list, patch: first, truncated: true };
      const offset = params.range.offset;
      return { ...list, patch: offset ? second : first, range: { offset, end: offset ? patch.length : first.length, total: patch.length, version: "patch-v1" } };
    });
    const pane = mountTaskReviewChanges(host, { deviceId: "dev", projectId: "project", taskId: "task", snapshot, directory, callRpc });
    await waitForFile(host);
    await vi.waitFor(() => expect(host.querySelector("[data-review-more]")?.textContent).toContain(`${first.length} of ${patch.length}`));
    const address = { deviceId: "dev", entityId: "project", kind: "task-review-patch", sub: JSON.stringify(["task", "snap-1", "repo-a", "src/a.js", "old..new"]) };
    expect((await readCached(address)).value).toMatchObject({ paged: true, of: "patch-v1" });
    expect((await readCached(address)).value.patch).toBeUndefined();
    host.querySelector("[data-review-more]").click();
    await vi.waitFor(() => expect(host.querySelector("[data-review-more]")).toBeNull());
    expect(callRpc).toHaveBeenCalledWith("tasks.review.diff", expect.objectContaining({ range: { offset: first.length, bytes: expect.any(Number) } }));
    pane.dispose();
  });

  it("opens and highlights an initial old-side anchor", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const callRpc = vi.fn(async (_method, params) => params.paths ? { ...list, patch } : list);
    const pane = mountTaskReviewChanges(host, { deviceId: "dev", projectId: "project", taskId: "task", snapshot, directory, callRpc,
      anchor: { path: "src/a.js", side: "old", line: 1 } });
    // The file opens before the patch's cache write and readback apply the anchor.
    await vi.waitFor(() => {
      expect(host.querySelector("tr.task-review-anchor")?.dataset.oldLine).toBe("1");
      expect(host.querySelector('[data-review-path="src/a.js"] [data-review-expand]')?.getAttribute("aria-expanded")).toBe("true");
    });
    pane.dispose();
  });

  it("reveals a path beyond the truncated listing, but returns false for an unchanged path", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const short = { ...list, files: [], files_truncated: true };
    const callRpc = vi.fn(async (_method, params) => params.paths ? { ...list, patch } : short);
    const pane = mountTaskReviewChanges(host, { deviceId: "dev", projectId: "project", taskId: "task", snapshot, directory, callRpc });
    await vi.waitFor(() => expect(host.textContent).toContain("first 1,000 changed files"));
    const revealed = await pane.reveal({ path: "src/a.js", side: "new", line: 1 });
    expect(revealed).toBe(true);
    expect(host.querySelector("tr.task-review-anchor").dataset.newLine).toBe("1");
    pane.dispose();

    const completeHost = document.createElement("div");
    document.body.append(completeHost);
    const complete = mountTaskReviewChanges(completeHost, { deviceId: "dev", projectId: "project", taskId: "other-task", snapshot, directory,
      callRpc: async () => ({ ...list, files: [], files_truncated: false }) });
    await vi.waitFor(() => expect(completeHost.textContent).toContain("No committed changes"));
    expect(await complete.reveal({ path: "README.md", side: "new", line: 1 })).toBe(false);
    complete.dispose();
  });

  it("waits for an initial anchor read when reveal is called again", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    let answerPatch;
    const pending = new Promise((resolve) => { answerPatch = resolve; });
    const callRpc = vi.fn(async (_method, params) => params.paths ? pending : list);
    const anchor = { path: "src/a.js", side: "new", line: 1 };
    const pane = mountTaskReviewChanges(host, { deviceId: "dev", projectId: "project", taskId: "task", snapshot, directory, callRpc, anchor });
    await vi.waitFor(() => expect(callRpc).toHaveBeenCalledWith("tasks.review.diff", expect.objectContaining({ paths: ["src/a.js"] })));
    const resolved = vi.fn();
    const again = pane.reveal(anchor).then(resolved);
    // Complete a listing read while the patch is deliberately still pending.
    await pane.refresh();
    expect(resolved).not.toHaveBeenCalled();
    answerPatch({ ...list, patch });
    await again;
    expect(resolved).toHaveBeenCalledWith(true);
    expect(callRpc.mock.calls.filter(([, params]) => params.paths)).toHaveLength(1);
    pane.dispose();
  });

  it("rechecks an open cached patch error after the source recovers", async () => {
    const listAddress = { deviceId: "dev", entityId: "project", kind: "task-review-changes", sub: JSON.stringify(["task", "snap-1", "repo-a"]) };
    const patchAddress = { ...listAddress, kind: "task-review-patch", sub: JSON.stringify(["task", "snap-1", "repo-a", "src/a.js", "old..new"]) };
    await writeCached(listAddress, { ...list, read_error: "Source unavailable" });
    await writeCached(patchAddress, { patch, content_key: "v1", read_error: "Source unavailable" });
    const host = document.createElement("div");
    document.body.append(host);
    const callRpc = vi.fn(async (_method, params) => params.paths ? { ...list, patch: "" } : list);
    const pane = mountTaskReviewChanges(host, { deviceId: "dev", projectId: "project", taskId: "task", snapshot, directory, callRpc });
    await waitForFile(host);
    await waitForPatch(host);
    await pane.refresh();
    await vi.waitFor(() => expect(host.textContent).not.toContain("Source unavailable"));
    expect(callRpc).toHaveBeenCalledWith("tasks.review.diff", expect.objectContaining({ paths: ["src/a.js"], patch: false }));
    expect((await readCached(patchAddress)).value.read_error).toBeUndefined();
    expect(host.textContent).not.toContain("Source unavailable");
    pane.dispose();
  });

  it("keeps keyboard focus on the same file control through repaint", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const callRpc = vi.fn(async (_method, params) => params.paths ? { ...list, patch } : list);
    const pane = mountTaskReviewChanges(host, { deviceId: "dev", projectId: "project", taskId: "task", snapshot, directory, callRpc });
    await waitForFile(host);
    await waitForPatch(host);
    const expand = host.querySelector("[data-review-expand]");
    expand.focus();
    expand.click();
    expect(host.querySelector("[data-review-expand]").ariaExpanded).toBe("false");
    document.activeElement.click();
    await waitForPatch(host);
    expect(document.activeElement).toBe(host.querySelector('[data-review-path="src/a.js"] [data-review-expand]'));
    const viewed = host.querySelector("[data-review-viewed]");
    viewed.focus();
    viewed.click();
    await watchUiState.mock.results.at(-1).value.flush();
    expect(document.activeElement).toBe(host.querySelector('[data-review-path="src/a.js"] [data-review-viewed]'));
    pane.dispose();
  });

  it("keeps focus on Load more while pages remain, then moves to the file toggle", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const cuts = [patch.slice(0, 42), patch.slice(42, 83), patch.slice(83)];
    const ends = [42, 83, patch.length];
    const callRpc = vi.fn(async (_method, params) => {
      if (!params.paths) return list;
      if (!params.range) return { ...list, patch: cuts[0], truncated: true };
      const index = [0, 42, 83].indexOf(params.range.offset);
      return { ...list, patch: cuts[index], range: { offset: params.range.offset, end: ends[index], total: patch.length, version: "patch-v1" } };
    });
    const pane = mountTaskReviewChanges(host, { deviceId: "dev", projectId: "project", taskId: "task", snapshot, directory, callRpc });
    await waitForFile(host);
    await vi.waitFor(() => expect(host.querySelector("[data-review-more]")?.textContent).toContain(`42 of ${patch.length}`));
    const firstMore = host.querySelector("[data-review-more]");
    firstMore.focus();
    firstMore.click();
    await vi.waitFor(() => expect(host.querySelector("[data-review-more]")?.textContent).toContain(`83 of ${patch.length}`));
    expect(document.activeElement).toBe(host.querySelector("[data-review-more]"));
    document.activeElement.click();
    await vi.waitFor(() => expect(host.querySelector("[data-review-more]")).toBeNull());
    expect(document.activeElement).toBe(host.querySelector("[data-review-expand]"));
    pane.dispose();
  });

  it("keeps a viewed mark across snapshots only for the same file content", async () => {
    const mountSnapshot = async (id, contentKey, source = directory) => {
      const host = document.createElement("div");
      document.body.append(host);
      const answer = { ...list, files: [{ ...files[0], content_key: contentKey }] };
      const pane = mountTaskReviewChanges(host, { deviceId: "dev", projectId: "project", taskId: "task", snapshot: { id }, directory: source,
        callRpc: async () => answer });
      await waitForFile(host);
      // Negative viewed checks must run after saved UI state has hydrated.
      await watchUiState.mock.results.at(-1).value.ready;
      return { host, pane };
    };
    const first = await mountSnapshot("snap-1", "content-a");
    first.host.querySelector("[data-review-viewed]").click();
    await vi.waitFor(async () => expect((await readUiRecord(viewedAddress))?.value.viewed["src/a.js"]).toBe("content-a"));
    expect(first.host.querySelector("[data-review-viewed]").getAttribute("aria-pressed")).toBe("true");
    first.pane.dispose();

    const unchanged = await mountSnapshot("snap-2", "content-a");
    expect(unchanged.host.querySelector("[data-review-viewed]").getAttribute("aria-pressed")).toBe("true");
    unchanged.pane.dispose();

    const edited = await mountSnapshot("snap-3", "content-b");
    expect(edited.host.querySelector("[data-review-viewed]").getAttribute("aria-pressed")).toBe("false");
    edited.pane.dispose();

    const otherDirectory = await mountSnapshot("snap-4", "content-a", { id: "repo-b" });
    expect(otherDirectory.host.querySelector("[data-review-viewed]").getAttribute("aria-pressed")).toBe("false");
    otherDirectory.pane.dispose();
  });
});

describe("selected review comparisons", () => {
  const commit = "a".repeat(40);
  it("keeps the commit selection on listing and paged patch reads, with a cache-backed file tree", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const onSelectPath = vi.fn();
    const callRpc = vi.fn(async (_method, params) => params.paths ? { ...list, patch } : list);
    const pane = mountTaskReviewChanges(host, { deviceId: "dev", projectId: "project", taskId: "task", snapshot, directory, callRpc,
      comparison: { mode: "commit", commit }, path: "src/a.js", onSelectPath });
    await waitForPatch(host);
    expect(host.querySelector('[aria-label="Changed files"] [data-review-tree-path]')).not.toBeNull();
    expect(host.querySelector('[data-review-tree-path]').getAttribute("aria-level")).toBe("2");
    expect(host.querySelector('[data-review-tree-directory]').textContent.trim()).toBe("src");
    expect(callRpc.mock.calls.every(([, params]) => params.mode === "commit" && params.commit === commit)).toBe(true);
    host.querySelector("[data-review-tree-path]").click();
    expect(onSelectPath).toHaveBeenCalledWith("src/a.js");
    const address = { deviceId: "dev", entityId: "project", kind: "task-review-commit-patch", sub: JSON.stringify(["task", "snap-1", "repo-a", commit, "src/a.js", "old..new"]) };
    expect((await readCached(address)).value.patch).toContain("+new");
    pane.dispose();
  });

  it("reads since changes from the last reviewed revision and explains rewritten baselines", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const callRpc = vi.fn(async () => ({ ...list, rewritten: true, since_baseline: "base" }));
    const pane = mountTaskReviewChanges(host, { deviceId: "dev", projectId: "project", taskId: "task", snapshot, directory, callRpc,
      comparison: { mode: "since", from_snapshot_id: "prior" } });
    await waitForFile(host);
    expect(callRpc).toHaveBeenCalledWith("tasks.review.diff", expect.objectContaining({ mode: "since", from_snapshot_id: "prior" }));
    expect(host.textContent).toContain("History changed");
    expect(host.textContent).toContain("whole revision");
    pane.dispose();
  });

  it("draws existing line comments read-only under their exact commit line", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const comments = [{ id: "comment", body: "Please rename this", anchor: { snapshot_id: snapshot.id, directory_id: directory.id, path: "src/a.js", side: "new", line: 1, commit } }];
    const pane = mountTaskReviewChanges(host, { deviceId: "dev", projectId: "project", taskId: "task", snapshot, directory,
      callRpc: async (_method, params) => params.paths ? { ...list, patch } : list, comparison: { mode: "commit", commit }, path: "src/a.js", comments });
    await vi.waitFor(() => expect(host.textContent).toContain("Please rename this"));
    expect(host.querySelector("[data-review-comment]")).toBeNull();
    pane.dispose();
  });

  it("reports an unreadable selected commit for whole-range anchor fallback", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const onUnreadableCommit = vi.fn();
    const pane = mountTaskReviewChanges(host, { deviceId: "dev", projectId: "project", taskId: "task", snapshot, directory,
      comparison: { mode: "commit", commit }, onUnreadableCommit,
      callRpc: async () => { throw Object.assign(new Error("Commit is outside range"), { code: "invalid_params", details: { reason: "commit_outside_range" } }); } });
    await vi.waitFor(() => expect(onUnreadableCommit).toHaveBeenCalled());
    pane.dispose();
  });
});

describe("since comparison comment positions", () => {
  it.each([
    ["previous_head", false],
    ["base", true],
  ])("only reuses old-side range anchors when since baseline is %s", async (baseline, showOld) => {
    const host = document.createElement("div");
    document.body.append(host);
    const anchor = { snapshot_id: snapshot.id, directory_id: directory.id, path: "src/a.js", line: 1 };
    const comments = [
      { id: "old-comment", body: "Old range position", anchor: { ...anchor, side: "old" } },
      { id: "new-comment", body: "Current head position", anchor: { ...anchor, side: "new" } },
    ];
    const answer = { ...list, since_baseline: baseline };
    const pane = mountTaskReviewChanges(host, { deviceId: "dev", projectId: "project", taskId: "task", snapshot, directory,
      comparison: { mode: "since", from_snapshot_id: "prior" }, path: "src/a.js", comments,
      callRpc: async (_method, params) => params.paths ? { ...answer, patch } : answer });
    await vi.waitFor(() => expect(host.textContent).toContain("Current head position"));
    expect(host.textContent.includes("Old range position")).toBe(showOld);
    pane.dispose();
  });
});

describe("kept review diff panes", () => {
  it("updates only inline threads while preserving open sections, source rows and scroll", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const callRpc = vi.fn(async (_method, params) => params.paths ? { ...list, patch } : list);
    const pane = mountTaskReviewChanges(host, { deviceId: "dev", projectId: "project", taskId: "task", snapshot, directory,
      path: "src/a.js", callRpc });
    await waitForPatch(host);
    const section = host.querySelector("[data-review-path]");
    const sourceRow = host.querySelector('tr[data-side="new"]');
    const scroll = host.querySelector(".task-review-diff-scroll");
    scroll.scrollTop = 37;
    scroll.scrollLeft = 19;
    const calls = callRpc.mock.calls.length;
    const anchor = { snapshot_id: snapshot.id, directory_id: directory.id, path: "src/a.js", side: "new", line: 1 };
    const comment = { id: "kept-comment", author: { kind: "agent", agent_id: "agent-1" }, body: "Fresh comment", anchor };
    pane.updateComments([comment], { "agent-1": { name: "Scout" } });
    expect(host.textContent).toContain("Scout");
    expect(host.textContent).toContain("Fresh comment");
    expect(host.querySelector("[data-review-path]")).toBe(section);
    expect(host.querySelector('tr[data-side="new"]')).toBe(sourceRow);
    expect(scroll.scrollTop).toBe(37);
    expect(scroll.scrollLeft).toBe(19);
    expect(host.querySelector("[data-review-expand]").getAttribute("aria-expanded")).toBe("true");
    expect(callRpc.mock.calls).toHaveLength(calls);
    pane.updateComments([]);
    expect(host.querySelector("[data-review-inline]")).toBeNull();
    pane.dispose();
  });

  it("opens cached immutable comparisons and bodies without refreshing them", async () => {
    const comparison = { mode: "commit", commit: "a".repeat(40) };
    const { reviewDiffAddress } = await import("../src/core/taskReviewReads.js");
    const scope = { deviceId: "dev", projectId: "project", taskId: "task", snapshot, directory };
    await writeCached(reviewDiffAddress(scope, comparison), list);
    await writeCached(reviewDiffAddress(scope, comparison, "src/a.js"), { patch, content_key: "v1" });
    const host = document.createElement("div");
    document.body.append(host);
    const callRpc = vi.fn();
    const pane = mountTaskReviewChanges(host, { ...scope, comparison, path: "src/a.js", callRpc });
    await waitForPatch(host);
    await pane.selectPath("src/a.js");
    expect(callRpc).not.toHaveBeenCalled();
    pane.dispose();
  });
});

describe("review selection races", () => {
  const pathB = "src/b.js";
  const patchB = patch.replaceAll("src/a.js", pathB);
  const listing = { ...list, files: [...files, { ...files[0], path: pathB }] };
  async function deferredPane() {
    const host = document.createElement("div");
    document.body.append(host);
    let resolveA;
    const delayedA = new Promise((resolve) => { resolveA = resolve; });
    const callRpc = vi.fn(async (_method, params) => {
      if (!params.paths) return listing;
      return params.paths[0] === "src/a.js" ? delayedA : { ...listing, patch: patchB };
    });
    const pane = mountTaskReviewChanges(host, { deviceId: "dev", projectId: "project", taskId: "task", snapshot, directory, callRpc });
    await waitForFile(host);
    return { host, pane, callRpc, resolveA: () => resolveA({ ...listing, patch }) };
  }
  function observeScroll() {
    const paths = [];
    const previous = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function () { paths.push(this.closest("[data-review-path]")?.dataset.reviewPath); };
    return { paths, restore() { Element.prototype.scrollIntoView = previous; } };
  }

  it("lets only the latest selected file scroll after an earlier patch completes", async () => {
    const { host, pane, callRpc, resolveA } = await deferredPane();
    const scroll = observeScroll();
    try {
      const first = pane.selectPath("src/a.js");
      await vi.waitFor(() => expect(callRpc).toHaveBeenCalledWith("tasks.review.diff", expect.objectContaining({ paths: ["src/a.js"] })));
      const second = pane.selectPath(pathB);
      resolveA();
      await Promise.all([first, second]);
      expect(scroll.paths).toEqual([pathB]);
      expect(host.querySelector('[data-review-tree-path="src/b.js"]').getAttribute("aria-selected")).toBe("true");
    } finally { pane.dispose(); scroll.restore(); }
  });

  it("does not restore an old anchor after another file is selected", async () => {
    const { host, pane, callRpc, resolveA } = await deferredPane();
    const scroll = observeScroll();
    try {
      const first = pane.reveal({ path: "src/a.js", side: "new", line: 1 });
      await vi.waitFor(() => expect(callRpc).toHaveBeenCalledWith("tasks.review.diff", expect.objectContaining({ paths: ["src/a.js"] })));
      const second = pane.selectPath(pathB);
      resolveA();
      const [revealed] = await Promise.all([first, second]);
      expect(revealed).toBe(false);
      expect(scroll.paths).toEqual([pathB]);
      expect(host.querySelector("tr.task-review-anchor")).toBeNull();
    } finally { pane.dispose(); scroll.restore(); }
  });
});

describe("anchored paths missing from a comparison", () => {
  it.each([
    ["commit", true],
    ["changes", false],
  ])("clears a missing initial anchored path only for %s selection", async (mode, clearsPath) => {
    const host = document.createElement("div");
    document.body.append(host);
    const onSelectPath = vi.fn();
    const anchor = { path: "src/missing.js", side: "new", line: 7 };
    const comparison = { mode, ...(mode === "commit" ? { commit: "a".repeat(40) } : {}) };
    const pane = mountTaskReviewChanges(host, { deviceId: "dev", projectId: "project", taskId: "task", snapshot, directory,
      path: anchor.path, anchor, comparison, onSelectPath, callRpc: async () => list });
    try {
      await waitForFile(host);
      expect(await pane.reveal(anchor)).toBe(false);
      if (clearsPath) expect(onSelectPath).toHaveBeenCalledWith("");
      else expect(onSelectPath).not.toHaveBeenCalled();
    } finally { pane.dispose(); }
  });
});


describe('Since line composition', () => {
  it.each([['previous_head', false], ['base', true]])('allows old-side composition only under %s baseline', async (baseline, oldAllowed) => {
    const host = document.createElement('div'); document.body.append(host);
    const onComment = vi.fn();
    const pane = mountTaskReviewChanges(host, { deviceId: 'dev', projectId: 'project', taskId: 'task', snapshot, directory,
      comparison: { mode: 'since', from_snapshot_id: 'prior' }, priorRevision: 1, onComment, path: 'src/a.js',
      callRpc: async (_method, params) => ({ ...list, since_baseline: baseline, ...(params.paths ? { patch } : {}) }) });
    await waitForPatch(host);
    expect(Boolean(host.querySelector('[data-review-comment][data-side="old"]'))).toBe(oldAllowed);
    host.querySelector('[data-review-comment][data-side="new"]').click();
    expect(onComment).toHaveBeenCalledWith({ snapshot_id: snapshot.id, directory_id: directory.id, path: 'src/a.js', side: 'new', line: 1 });
    if (oldAllowed) {
      host.querySelector('[data-review-comment][data-side="old"]').click();
      expect(onComment.mock.calls.at(-1)[0].side).toBe('old');
    } else {
      const hint = host.querySelector('[data-review-since-hint]');
      expect(hint.textContent).toContain('To comment on previous-head lines');
      expect(hint.querySelector('a').getAttribute('href')).toContain('/review/r1/all/repo-a/src/a.js');
      expect(host.querySelector('button[disabled][data-side="old"]')).toBeNull();
    }
    pane.dispose();
  });
});


it("does not place an active composer under another commit or directory's matching line", async () => {
  const commit = 'a'.repeat(40);
  const anchor = { snapshot_id: snapshot.id, directory_id: directory.id, path: 'src/a.js', side: 'new', line: 1, commit };
  const contexts = [{ directory, comparison: { mode: 'commit', commit: 'b'.repeat(40) } },
    { directory: { id: 'other-directory' }, comparison: { mode: 'commit', commit } }];
  for (const context of contexts) {
    const host = document.createElement('div'); document.body.append(host);
    const pane = mountTaskReviewChanges(host, { deviceId: 'dev', projectId: 'project', taskId: 'task', snapshot,
      path: 'src/a.js', ...context, callRpc: async (_method, params) => params.paths ? { ...list, patch } : list });
    await waitForPatch(host);
    const composer = document.createElement('tr'); composer.innerHTML = '<td><textarea>Original context</textarea></td>';
    expect(pane.placeComposer(composer, anchor)).toBe(false);
    expect(host.contains(composer)).toBe(false);
    pane.dispose(); host.remove();
  }
});

describe("Files changed opening policy", () => {
  const scope = { deviceId: "dev", projectId: "project", taskId: "task", snapshot, directory };
  const other = "src/b.js";
  const large = "src/generated.js";
  const listing = {
    ...list,
    files: [...files, { ...files[0], path: other }, { ...files[0], path: large, additions: 500 }],
    stat: { files_changed: 3, insertions: 502, deletions: 3 },
  };

  it("expands ordinary files but only reads patches near the viewport, without replacing a neighbouring editor", async () => {
    const watching = new Set();
    let show;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback) { show = target => callback([{ target, isIntersecting: true }]); }
      observe(target) { watching.add(target); }
      unobserve(target) { watching.delete(target); }
      disconnect() { watching.clear(); }
    });
    const host = document.createElement("div");
    document.body.append(host);
    const onListing = vi.fn();
    const callRpc = vi.fn(async (_method, { paths }) => paths
      ? { ...listing, patch: patch.replaceAll(files[0].path, paths[0]) } : listing);
    const pane = mountTaskReviewChanges(host, { ...scope, callRpc, onListing });
    try {
      await waitForFile(host);
      expect(onListing).toHaveBeenCalledWith(listing);
      expect([...host.querySelectorAll("[data-review-expand]")].map(el => el.ariaExpanded)).toEqual(["true", "true", "false"]);
      expect(callRpc.mock.calls.some(([, params]) => params.paths)).toBe(false);
      expect(watching.size).toBe(2);
      const visibleFile = path => [...watching].find(el => el.closest("[data-review-path]").dataset.reviewPath === path);
      show(visibleFile(files[0].path));
      await waitForPatch(host);
      expect(callRpc.mock.calls.filter(([, params]) => params.paths).map(([, params]) => params.paths)).toEqual([[files[0].path]]);
      const editor = document.createElement("tr");
      editor.innerHTML = '<td><textarea>Keep my draft</textarea></td>';
      pane.placeComposer(editor, { snapshot_id: snapshot.id, directory_id: directory.id, path: files[0].path, side: "new", line: 1 });
      editor.querySelector("textarea").focus();
      show(visibleFile(other));
      await vi.waitFor(() => expect(host.querySelectorAll(".task-review-diff-scroll")).toHaveLength(2));
      expect(document.activeElement).toBe(editor.querySelector("textarea"));
      host.querySelector('[data-review-path="src/b.js"] [data-review-expand]').click();
      expect(host.contains(editor)).toBe(true);
      expect(await pane.reveal({ path: large, side: "new", line: 1 })).toBe(true);
      expect(host.querySelector("tr.task-review-anchor").closest("[data-review-path]").dataset.reviewPath).toBe(large);
    } finally {
      pane.dispose();
      vi.unstubAllGlobals();
    }
    expect(watching.size).toBe(0);
  });

  it("folds viewed files across mounts until the content changes or the reader expands one", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const callRpc = vi.fn(async (_method, params) => params.paths ? { ...list, patch } : list);
    const mount = () => mountTaskReviewChanges(host, { ...scope, callRpc });
    const expanded = () => host.querySelector("[data-review-expand]").ariaExpanded;
    const first = mount();
    await waitForPatch(host);
    host.querySelector("[data-review-viewed]").click();
    await watchUiState.mock.results.at(-1).value.flush();
    expect(expanded()).toBe("false");
    first.dispose();
    host.replaceChildren();
    const second = mount();
    await waitForFile(host);
    expect(expanded()).toBe("false");
    host.querySelector("[data-review-expand]").click();
    await waitForPatch(host);
    expect(expanded()).toBe("true");
    expect(host.querySelector("[data-review-viewed]").ariaPressed).toBe("true");
    second.dispose();
    host.replaceChildren();
    const edited = mountTaskReviewChanges(host, { ...scope, snapshot: { id: "snap-2" },
      callRpc: async () => ({ ...list, files: [{ ...files[0], content_key: "v2" }], patch }) });
    await waitForPatch(host);
    expect(expanded()).toBe("true");
    edited.dispose();
  });

  it("shows change totals in the phone tree disclosure and closes it on selection", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const pane = mountTaskReviewChanges(host, { ...scope, callRpc: async () => ({ ...list, patch }) });
    await waitForFile(host);
    const toggle = () => host.querySelector("[data-review-tree-toggle]");
    expect(toggle().textContent).toMatch(/1 file\s*\+1\s*−1/);
    expect(toggle().ariaExpanded).toBe("false");
    toggle().click();
    expect(toggle().ariaExpanded).toBe("true");
    host.querySelector("[data-review-tree-path]").click();
    expect(toggle().ariaExpanded).toBe("false");
    pane.dispose();
  });
});
