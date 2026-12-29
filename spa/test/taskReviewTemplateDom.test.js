// @vitest-environment jsdom
// Review tasks must mount from held records before any wire request answers.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import fixture from "../../fixtures/api/v1/tasks.review.get.json";
import { columns, comment, task } from "./trackerWireFixture.js";
import { announced, called, holds, painted } from "./waits.js";

const delayed = vi.hoisted(() => ({ review: null, commits: null, commitReads: 0 }));
vi.mock("../src/core/localCache.js", async (original) => {
  const cache = await original();
  return { ...cache, readCached: async (address) => {
    if (address.kind === "task-review") await delayed.review;
    if (address.kind === "task-review-commits") await (typeof delayed.commits === "function" ? delayed.commits(address) : delayed.commits);
    const held = await cache.readCached(address);
    if (address.kind === "task-review-commits") delayed.commitReads++;
    return held;
  } };
});
vi.mock("../src/core/changeEvents.js", () => ({
  onBridgeGreeted: () => () => {},
  bridgeCapabilities: () => ({ tasks: {}, changes: { subscriptions: true, kinds: ["tasks"] } }),
  watchChanges: () => ({ dispose() {} }),
}));
vi.mock("../src/core/deviceReconnect.js", () => ({
  deviceSession: () => null,
  deviceWatch: () => ({ away: () => true, reconnecting: () => true, moved: () => () => {} }),
}));

const scope = { deviceId: "review-device", projectId: "review-project", taskId: "task-1" };
const commit = "2".repeat(40);
const path = "src/a.js";
const saved = { ...fixture.result.review, mode: "pull_request", snapshots: [{ ...fixture.result.review.snapshots[0],
  directories: [fixture.result.review.snapshots[0].directories[0]],
}] };
const anchor = { snapshot_id: saved.snapshots[0].id, directory_id: "dir-api", path, side: "new", line: 1, commit };

let cache, tasks, reviews, reads, support, mountTaskPage;
let host, page;
beforeEach(async () => {
  vi.resetModules();
  host = null;
  page = null;
  delayed.review = null;
  delayed.commits = null;
  delayed.commitReads = 0;
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  cache = await import("../src/core/localCache.js");
  await cache.wipeCache();
  tasks = await import("../src/core/trackerCache.js");
  reviews = await import("../src/core/taskReviewCache.js");
  reads = await import("../src/core/taskReviewReads.js");
  support = await import("../src/core/taskReviewSupport.js");
  ({ mountTaskPage } = await import("../src/core/trackerTaskPage.js"));
  host = document.createElement("div");
  host.scrollTo = vi.fn();
  document.body.append(host);
  await tasks.writeTasksRecord(scope.deviceId, scope.projectId, { tasks: [], columns: columns() });
});
afterEach(() => { page?.dispose(); host?.remove(); delayed.review = null; delayed.commits = null; });

async function seed({ summary = false, review = true } = {}) {
  const detail = { task: task({ id: scope.taskId, title: "Review the saved changes", ...(summary ? { review_summary: { status: "open" } } : {}) }),
    timeline: [comment({ id: "anchored-comment", body: "Keep this line.", anchor })] };
  await tasks.writeTaskRecord(scope.deviceId, scope.projectId, scope.taskId, detail);
  if (!review) return;
  await reviews.writeReviewRecord(scope, saved, 1);
  await support.rememberReviewSupport(scope.deviceId, { reviews: { get: true, diff: true, commits: true, commit: true } });
  const identity = { ...scope, snapshot: saved.snapshots[0], directory: saved.snapshots[0].directories[0] };
  await cache.writeCached(reads.reviewCommitsAddress(identity), { commits: [{ oid: commit, subject: "Saved change", author_name: "Ada" }] });
  for (const comparison of [{}, { mode: "commit", commit }]) {
    await cache.writeCached(reads.reviewDiffAddress(identity, comparison), { files: [{ path, content_key: "saved", status: "M" }] });
    await cache.writeCached(reads.reviewDiffAddress(identity, comparison, path), {
      content_key: "saved", truncated: false,
      patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n+const saved = true;\n`,
    });
  }
}

function mount(options = {}) {
  const navigate = vi.fn();
  page = mountTaskPage(host, { ...scope, projectKey: `${scope.deviceId}|${scope.projectId}`,
    feed: () => ({ items: [], workspaces: [] }), catalog: () => ({ providers: [] }),
    refreshCatalog: async () => ({ providers: [] }), callRpc: () => new Promise(() => {}), navigate, markReviewRoute: navigate, ...options,
  });
  return navigate;
}

describe("cached review task template", () => {
  it.each([true, false])("mounts the review template with summary=%s and no wire replies", async (summary) => {
    await seed({ summary });
    mount();
    await painted(holds(() => expect(host.querySelector(".review-task-template")).toBeTruthy()), host);
    await painted(holds(() => expect(host.querySelector("[data-review-commit]")?.textContent).toContain("Saved change")), host);
    expect(host.querySelector("[data-task-comment-bar] [data-task-composer]")).toBeTruthy();
    expect(host.querySelector(".task-review-comments #comment-anchored-comment")).toBeTruthy();
    expect(host.querySelector(".review-task-template .task-page-head .task-meta [data-task-status-chip]")).toBeTruthy();
    expect(host.querySelector(".task-rail")).toBeNull();
  });

  it("opens on Conversation and keeps the timeline mounted across counted tabs", async () => {
    await seed({ summary: true });
    const navigate = mount();
    const tab = name => host.querySelector(`button[data-review-view="${name}"]`);
    await painted(holds(() => expect(host.querySelector("[data-review-commit]")).toBeTruthy()), host);
    const entry = host.querySelector("#comment-anchored-comment");
    expect(tab("comments").getAttribute("aria-pressed")).toBe("true");
    expect(tab("comments").textContent).toContain("Conversation");
    expect(tab("commits").textContent).toContain("Commits");
    expect(tab("changes").textContent).toContain("Files changed");
    expect(host.querySelector("[data-task-comment-review]")).toBeNull();
    tab("commits").click();
    expect(navigate.mock.lastCall[0].review.view).toBe("commits");
    host.querySelector("[data-review-commit]").click();
    expect(tab("changes").getAttribute("aria-pressed")).toBe("true");
    expect(navigate.mock.lastCall[0].review).toMatchObject({ mode: "commit", commit });
    tab("comments").click();
    expect(host.querySelector("#comment-anchored-comment")).toBe(entry);
  });

  it("keeps an ordinary task's body and composer when no review is cached", async () => {
    await seed({ review: false });
    mount();
    await painted(holds(() => expect(host.querySelector("[data-task-composer]")).toBeTruthy()), host);
    expect(host.querySelector(".review-task-template")).toBeNull();
    expect(host.querySelector(".task-page-head h1").textContent).toBe("Review the saved changes");
  });

  it("opens /c anchors from cached review metadata when a summary chooses the template", async () => {
    await seed({ summary: true });
    const navigate = mount({ commentId: "anchored-comment" });
    const destination = expect.objectContaining({ review: expect.objectContaining({
      revision: 1, mode: "commit", commit, path, side: "new", line: 1,
    }) });
    await called(navigate, holds(() => expect(navigate).toHaveBeenCalledWith(destination)));
    await painted((root) => root.querySelector(".task-review-anchor"), host);
  });

  it("opens /c anchors when the task paints before its cached review metadata", async () => {
    await seed();
    let release;
    delayed.review = new Promise((resolve) => { release = resolve; });
    const navigate = mount({ commentId: "anchored-comment" });
    await painted((root) => root.querySelector("[data-task-composer]"), host);
    release();
    await painted((root) => root.querySelector(".review-task-template"), host);
    const destination = expect.objectContaining({ review: expect.objectContaining({
      mode: "commit", commit, path, line: 1,
    }) });
    await called(navigate, holds(() => expect(navigate).toHaveBeenCalledWith(destination)));
  });

  it("cannot navigate from a disposed page when a clicked anchor's cache read finishes", async () => {
    await seed({ summary: true });
    const navigate = mount();
    await painted(holds(() => expect(host.querySelector("[data-review-commit]")).toBeTruthy()), host);
    navigate.mockClear();
    let release;
    delayed.commits = new Promise((resolve) => { release = resolve; });
    const completed = delayed.commitReads;
    host.querySelector("[data-review-anchor]").click();
    page.dispose();
    release();
    await vi.waitFor(() => expect(delayed.commitReads).toBeGreaterThan(completed));
    expect(navigate).not.toHaveBeenCalled();
  });
  it("keeps ordinary tasks free of review creation controls on capable devices", async () => {
    await seed({ review: false });
    await support.rememberReviewSupport(scope.deviceId, { reviews: { get: true, snapshot: true, diff: true, comments: true } });
    mount();
    await painted(holds(() => expect(host.querySelector('[data-task-composer]')).toBeTruthy()), host);
    expect(host.querySelector('[data-task-composer]')).toBeTruthy();
    expect(host.querySelector('.review-task-template')).toBeNull();
    expect(host.querySelector('.task-review-navigation')).toBeNull();
    expect(host.querySelector('.task-review-title')).toBeNull();
    expect(host.querySelector('[data-review-view]')).toBeNull();
    expect(host.querySelector('[data-review-more]')).toBeNull();
    expect(host.querySelector('[data-review-snapshot-form]')).toBeNull();
  });

  it("retains Description, attachments, pending review comments and inline replies", async () => {
    await seed({ summary: true });
    await support.rememberReviewSupport(scope.deviceId, { reviews: { get: true, diff: true, comments: true, pullRequests: true } });
    const detail = await tasks.readTaskRecord(scope.deviceId, scope.projectId, scope.taskId);
    detail.task.body = 'The review brief stays available.';
    detail.task.attachments = [{ filename: 'brief.txt', path: 'brief.txt', mime: 'text/plain', size: 4 }];
    await tasks.writeTaskRecord(scope.deviceId, scope.projectId, scope.taskId, detail);
    mount();
    await painted((root) => root.querySelector("[data-review-pending]"), host);
    expect(host.querySelector('.task-review-description').textContent).toContain('The review brief stays available.');
    expect(host.querySelector('.task-review-description .task-page-attachments')).toBeTruthy();
    expect(host.querySelector('[data-task-comment-bar] [data-task-composer]')).toBeTruthy();
    expect(host.querySelector('[data-review-verdict]')).toBeTruthy();
    expect(host.querySelector('[data-review-reply]')).toBeTruthy();
    host.querySelector('[data-review-view="comments"]').click();
    host.querySelector('[data-review-reply]').click();
    await painted((root) => root.querySelector('.review-task-template[data-review-view="changes"]'), host);
    const reply = () => document.querySelector("[data-review-inline-composer] textarea");
    await announced((listener) => {
      document.addEventListener("focusin", listener);
      return () => document.removeEventListener("focusin", listener);
    }, () => document.activeElement === reply());
    expect(host.querySelector(".review-task-template").dataset.reviewView).toBe("changes");
    expect(document.activeElement).toBe(reply());
  });

  it("ignores an earlier anchor lookup after a rail selection", async () => {
    await seed({ summary: true });
    const mark = mount();
    await painted(holds(() => expect(host.querySelector('[data-review-commit]')).toBeTruthy()), host);
    mark.mockClear();
    const pending = Promise.withResolvers(); delayed.commits = pending.promise;
    const completed = delayed.commitReads;
    host.querySelector('[data-review-anchor]').click();
    host.querySelector('[data-review-range="all"]').click();
    pending.resolve();
    await vi.waitFor(() => expect(delayed.commitReads).toBeGreaterThan(completed));
    expect(mark).toHaveBeenCalledTimes(1);
    expect(mark.mock.calls[0][0].review.mode).toBe('all');
  });

  it("keeps the later anchor when lookups complete in reverse order", async () => {
    await seed({ summary: true });
    const mark = mount();
    await painted(holds(() => expect(host.querySelector('[data-review-commit]')).toBeTruthy()), host);
    mark.mockClear();
    const first = Promise.withResolvers(), second = Promise.withResolvers();
    const queue = [first.promise, second.promise]; delayed.commits = () => queue.shift();
    const button = host.querySelector('[data-review-anchor]');
    button.click(); button.dataset.reviewAnchor = JSON.stringify({ ...anchor, line: 2 }); button.click();
    second.resolve();
    await vi.waitFor(() => expect(mark).toHaveBeenCalledTimes(1));
    const completed = delayed.commitReads; first.resolve();
    await vi.waitFor(() => expect(delayed.commitReads).toBeGreaterThan(completed));
    expect(mark).toHaveBeenCalledTimes(1);
    expect(mark.mock.calls[0][0].review.line).toBe(2);
  });

  it("updates inline threads after timeline writes without remounting the open diff", async () => {
    await seed({ summary: true });
    mount();
    await painted((root) => root.querySelector('[data-review-commit]'), host);
    host.querySelector('[data-review-view="changes"]').click();
    await painted((root) => root.querySelector('.task-review-file tr[data-new-line]'), host);
    const section = host.querySelector('.task-review-file');
    const source = section.querySelector('tr[data-new-line]');
    expect(source).not.toBeNull();
    const scroll = section.querySelector('.task-review-diff-scroll');
    scroll.scrollTop = 37;
    const detail = await tasks.readTaskRecord(scope.deviceId, scope.projectId, scope.taskId);
    const { commit: _commit, ...rangeAnchor } = anchor;
    detail.timeline.push(comment({ id: 'later-comment', body: 'A newly arrived thread.', anchor: rangeAnchor }));
    await tasks.writeTaskRecord(scope.deviceId, scope.projectId, scope.taskId, detail);
    await painted((root) => root.querySelector('.task-review-file [data-review-inline-comment="later-comment"]'), host);
    expect(host.querySelector('.task-review-file')).toBe(section);
    expect(section.querySelector('tr[data-new-line]')).toBe(source);
    expect(section.querySelector('[data-review-expand]').getAttribute('aria-expanded')).toBe('true');
    expect(scroll.scrollTop).toBe(37);
  });

});

it("selects the legacy template from a compact marker before the review record is cached", async () => {
  const detail = { task: task({ id: scope.taskId, title: "Retained review", legacy_review: true }), timeline: [] };
  await tasks.writeTaskRecord(scope.deviceId, scope.projectId, scope.taskId, detail);
  await support.rememberReviewSupport(scope.deviceId, { reviews: { get: true, snapshotRetired: true } });
  mount();
  await painted(holds(() => expect(host.querySelector('.review-task-template [data-task-review]')).not.toBeNull()), host);
  expect(host.querySelector('[data-task-comment-bar] [data-task-composer]')).not.toBeNull();
});
