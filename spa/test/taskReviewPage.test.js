// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wipeCache } from "../src/core/localCache.js";
import { wipeUiRecords } from "../src/core/localUiStore.js";
import { rememberReviewSupport } from "../src/core/taskReviewSupport.js";
import { writeReviewRecord } from "../src/core/taskReviewCache.js";
import { mountTaskReviewPage } from "../src/core/taskReviewPage.js";
import { COLD_REVIEW_RETRY_DELAYS_MS } from "../src/core/coldReviewRead.js";
import fixture from "../../fixtures/api/v1/tasks.review.get.json";
import prFixture from "../../fixtures/api/v1/tasks.review.open.json";
import { painted } from "./waits.js";

const panes = vi.hoisted(() => ({ changes: vi.fn(), files: vi.fn(), refresh: vi.fn(), request: vi.fn(async () => ({ close() {} })) }));
vi.mock("../src/core/workspaceReviewEntry.js", () => ({ openWorkspaceReview: panes.request }));
vi.mock("../src/core/taskReviewChanges.js", () => ({ mountTaskReviewChanges: (host, options) => {
  panes.changes(options); host.textContent = `Changes ${options.directory.id}`;
  return { dispose() {}, refresh: panes.refresh };
} }));
vi.mock("../src/core/taskReviewFiles.js", () => ({ mountTaskReviewFiles: (host, options) => {
  panes.files(options); host.textContent = `Files ${options.directory.id} ${options.path || ""}`;
  return { dispose() {}, refresh: panes.refresh, open: vi.fn() };
} }));

const scope = { deviceId: "review-page", projectId: "proj-1", taskId: "task-1" };
const support = { get: true, snapshot: true, diff: true, complete: true, comments: false };
const review = fixture.result.review;
let page;
beforeEach(async () => {
  page?.dispose(); vi.clearAllMocks(); await wipeCache(); await wipeUiRecords();
  document.body.innerHTML = '<div id="review"></div>';
});
async function mount(saved = review, cachedSupport = support, over = {}) {
  await rememberReviewSupport(scope.deviceId, { reviews: cachedSupport });
  if (saved) await writeReviewRecord(scope, saved, 1);
  page = mountTaskReviewPage(document.querySelector("#review"), {
    ...scope, callRpc: vi.fn(() => new Promise(() => {})),
    workspaces: () => [], task: () => ({ id: scope.taskId }), onTaskChanged: vi.fn(), ...over,
  });
  await painted(() => document.querySelector('[data-review-snapshot]'));
}

it("routes cached PRs to read-only controls and suppresses legacy git actions", async () => {
  const cachedSupport = { ...support, act: true, pullRequests: true, open: true, push: true };
  await mount(prFixture.result.review, cachedSupport);
  expect(document.querySelector('[data-review-read-only]').textContent).toContain("Open");
  expect(document.querySelector('[data-review-save]')).toBeNull();
  expect(document.querySelector('[data-review-complete]')).toBeNull();
  expect(document.querySelector('[data-review-act]')).toBeNull();
  expect(panes.changes).toHaveBeenCalled();

  await writeReviewRecord(scope, { ...prFixture.result.review, version: 2,
    pull_request: { ...prFixture.result.review.pull_request, status: "approved" } }, 2);
  await painted(() => document.querySelector('[data-review-read-only]')?.textContent.includes("Approved"));
  expect(document.querySelector('[data-review-act]')).toBeNull();
});

it("renders legacy reviews read-only with an explicit close and a prefilled workspace request", async () => {
  await mount(review, { ...support, act: true, pullRequests: true, open: true, forTask: true, push: true });
  expect(document.querySelector('[data-review-save]')).toBeNull();
  expect(document.querySelector('[data-review-more] [data-review-close-legacy]')).not.toBeNull();
  expect(document.querySelector('[data-review-act]')).toBeNull();
  expect(document.body.textContent).toContain('Legacy review (read-only)');
  document.querySelector('[data-review-request-legacy]').click();
  await vi.waitFor(() => expect(panes.request).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'workspace-1', forTaskId: 'task-1' })));
  expect(document.querySelector('[data-review-read-only]')).toBeNull();
});

it("renders every saved directory and switches Changes to embedded Files in the same directory", async () => {
  await mount();
  const viewGroup = document.querySelector('[role="group"][aria-label="Directory view"]');
  expect(viewGroup).not.toBeNull();
  expect([...viewGroup.querySelectorAll('button')].map((button) => button.textContent.trim())).toEqual(["Changes", "Files", "Comments"]);
  expect([...document.querySelectorAll('[data-directory]')].map((node) => node.textContent)).toEqual(["API", "Notes", "Removed source"]);
  expect(document.querySelector("#review").textContent).toContain("2 uncommitted files not in this review");
  panes.changes.mock.calls[0][0].onOpenFile("unchanged.txt");
  await vi.waitFor(() => expect(panes.files.mock.calls.at(-1)[0].directory.id).toBe("dir-api"));
  expect(panes.files.mock.calls.at(-1)[0]).toMatchObject({ directory: { id: "dir-api" }, path: "unchanged.txt" });
});

it("defaults non-Git directories to Files and says the files are live", async () => {
  await mount();
  document.querySelector('[data-directory="dir-notes"]').click();
  await vi.waitFor(() => expect(panes.files.mock.calls.at(-1)[0].directory.id).toBe("dir-notes"));
  expect(document.querySelector("#review").textContent).toContain("Not a Git repository");
  expect(document.querySelector("#review").textContent).toContain("Live files — not saved with this review");
  document.querySelector('[data-review-view="changes"]').click();
  await painted(() => document.querySelector('[data-review-open-files]'));
});

it("keeps old snapshot anchors and reports unavailable context after history replacement", async () => {
  const old = { ...review.snapshots[0], id: "old", number: 1 };
  const latest = { ...review.snapshots[0], id: "new", number: 2 };
  await mount({ ...review, version: 2, snapshots: [old, latest] });
  await page.openAnchor({ snapshot_id: "old", directory_id: "dir-api", path: "old.txt", side: "old", line: 2 });
  await vi.waitFor(() => expect(document.querySelector('[data-review-snapshot]').value).toBe("old"));
  await page.openAnchor({ snapshot_id: "gone", directory_id: "dir-api", path: "old.txt", side: "old", line: 2 });
  expect(document.querySelector("#review").textContent).toContain("Original review context unavailable");
});

it("does not call review verbs or draw actions without cached support", async () => {
  const callRpc = vi.fn();
  page = mountTaskReviewPage(document.querySelector("#review"), { ...scope, callRpc });
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(callRpc).not.toHaveBeenCalled();
  expect(document.querySelector('[data-review-update]')).toBeNull();
});

it("shows the pending tray and verdict bar and places lifecycle controls in More", async () => {
  await mount({ ...review, mode: 'pull_request' }, { ...support, pullRequests: true, comments: true });
  expect(document.querySelector('[data-review-pending]')).not.toBeNull();
  expect(document.querySelector('[data-review-more] [data-review-save]')).toBeNull();
  expect(document.querySelector('[data-review-verdict="approve"]')).not.toBeNull();
});

it("restores a URL selection offline and preserves path and line when changing revision", async () => {
  const older = { ...review.snapshots[0], id: 'older', number: 1 };
  const newer = { ...review.snapshots[0], id: 'newer', number: 2 };
  const saved = { ...review, snapshots: [older, newer] };
  await rememberReviewSupport(scope.deviceId, { reviews: support });
  await writeReviewRecord(scope, saved, 1);
  const navigate = vi.fn();
  page = mountTaskReviewPage(document.querySelector('#review'), {
    ...scope, callRpc: vi.fn(() => new Promise(() => {})), markReviewRoute: navigate,
    reviewRoute: { revision: 1, mode: 'all', directoryId: 'dir-api', path: 'cached.js', side: 'new', line: 42 },
  });
  await page.ready;
  expect(panes.changes.mock.calls.at(-1)[0]).toMatchObject({ snapshot: { id: 'older' }, path: 'cached.js', anchor: { path: 'cached.js', side: 'new', line: 42 } });
  const select = document.querySelector('[data-review-snapshot]');
  select.value = 'newer'; select.dispatchEvent(new Event('change'));
  expect(navigate.mock.calls.at(-1)[0].review).toMatchObject({ revision: 2, path: 'cached.js', side: 'new', line: 42 });
  expect(panes.changes.mock.calls.at(-1)[0].snapshot.id).toBe('newer');
});

it('falls back to an all-changes URL when a linked comparison is unsupported', async () => {
  await rememberReviewSupport(scope.deviceId, { reviews: support });
  await writeReviewRecord(scope, review, 1);
  const navigate = vi.fn();
  page = mountTaskReviewPage(document.querySelector('#review'), {
    ...scope, callRpc: vi.fn(() => new Promise(() => {})), markReviewRoute: navigate,
    reviewRoute: { revision: 1, mode: 'commit', commit: 'a'.repeat(40), directoryId: 'dir-api', path: 'a.js' },
  });
  await page.ready;
  expect(document.querySelector('[data-review-range="all"]').getAttribute('aria-pressed')).toBe('true');
  expect(navigate.mock.calls.at(-1)[0].review).toMatchObject({ mode: 'all', path: 'a.js' });
});

it("keeps automatic refresh metadata-only while an explicit Refresh can retry the pane", async () => {
  await mount();
  page.refresh();
  expect(panes.refresh).not.toHaveBeenCalled();
  document.querySelector('[data-review-refresh]').click();
  expect(panes.refresh).toHaveBeenCalledTimes(1);
});


it("enables line composition in both panes and disables verdicts on older revisions", async () => {
  const first = { ...review.snapshots[0], id: 'first', number: 1 };
  const second = { ...first, id: 'second', number: 2 };
  await mount({ ...review, mode: 'pull_request', snapshots: [first, second] }, { ...support, pullRequests: true, comments: true });
  expect(panes.changes.mock.calls.at(-1)[0].onComment).toBeTypeOf('function');
  expect([...document.querySelectorAll('[data-review-verdict]')].every((button) => !button.disabled)).toBe(true);
  const select = document.querySelector('[data-review-snapshot]');
  select.value = 'first'; select.dispatchEvent(new Event('change'));
  await painted(() => document.querySelector('[data-review-draft-revision]')?.textContent.includes('earlier revision'));
  expect([...document.querySelectorAll('[data-review-verdict]')].every((button) => button.disabled)).toBe(true);
  document.querySelector('[data-review-view="files"]').click();
  expect(panes.files.mock.calls.at(-1)[0].onComment).toBeTypeOf('function');
});


it("gates commit composing independently from commit reads, and still allows Files comments", async () => {
  const saved = review.snapshots[0];
  const capability = { ...support, comments: true, commits: true, commit: true, anchorCommit: false };
  await mount({ ...review, mode: 'pull_request' }, { ...capability, pullRequests: true }, { reviewRoute: { revision: saved.number, mode: 'commit', commit: 'a'.repeat(40), directoryId: 'dir-api' } });
  expect(panes.changes.mock.calls.at(-1)[0].comparison.mode).toBe('commit');
  expect(panes.changes.mock.calls.at(-1)[0].onComment).toBeUndefined();
  expect(document.querySelector('[data-review-comment-unavailable]').hidden).toBe(false);
  await rememberReviewSupport(scope.deviceId, { reviews: { ...capability, pullRequests: true, anchorCommit: true } });
  await vi.waitFor(() => expect(panes.changes.mock.calls.at(-1)[0].onComment).toBeTypeOf('function'));
  document.querySelector('[data-review-view="files"]').click();
  expect(panes.files.mock.calls.at(-1)[0].onComment).toBeTypeOf('function');
});

it("jumps a Files draft back to its unchanged source line in Files", async () => {
  const markReviewRoute = vi.fn();
  await mount({ ...review, mode: 'pull_request' }, { ...support, pullRequests: true, comments: true }, { markReviewRoute });
  document.querySelector('[data-review-view="files"]').click();
  const anchor = { snapshot_id: review.snapshots[0].id, directory_id: 'dir-api', path: 'unchanged.js', side: 'new', line: 12 };
  panes.files.mock.calls.at(-1)[0].onComment(anchor);
  await painted(() => document.querySelector('[data-review-inline-composer] textarea'));
  const field = document.querySelector('[data-review-inline-composer] textarea');
  field.value = 'Unchanged context'; field.dispatchEvent(new Event('input'));
  await painted(() => document.querySelector('[data-review-draft-jump]'));
  document.querySelector('[data-review-draft-jump]').click();
  expect(markReviewRoute.mock.calls.at(-1)[0].review).toMatchObject({ view: 'files', path: 'unchanged.js', side: 'new', line: 12 });
});

it.each([undefined, "snapshot"])("makes legacy review mode %s read-only even with comment support", async (mode) => {
  await mount({ ...review, mode }, { ...support, comments: true, reject: true, author: true, pullRequests: true });
  expect(document.querySelector('[data-review-verdict-host]').textContent).toBe("");
  expect(document.querySelector('[data-review-inline-composer]')).toBeNull();
  expect(panes.changes.mock.calls.at(-1)[0].onComment).toBeUndefined();
  expect(document.querySelector('[data-review-reviewer]')).toBeNull();
  expect(document.querySelector('[data-review-comment-unavailable]').hidden).toBe(true);
});

it("hides More and recovers the verdict controls after a cold review read times out", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await rememberReviewSupport(scope.deviceId, { reviews: { ...support, pullRequests: true, comments: true } });
    const reviewReads = vi.fn()
      .mockRejectedValueOnce(new Error("Request timed out"))
      .mockRejectedValueOnce(new Error("Request timed out"))
      .mockResolvedValue(prFixture.result);
    const callRpc = vi.fn((method) => method === "tasks.review.get" ? reviewReads() : new Promise(() => {}));
    page = mountTaskReviewPage(document.querySelector("#review"), { ...scope, callRpc, workspaces: () => [], task: () => ({ id: scope.taskId }) });
    await vi.waitFor(() => expect(document.querySelector("[data-review-error]").textContent).toContain("timed out"));
    expect(document.querySelector("[data-review-more]").hidden).toBe(true);
    expect(document.querySelector('[data-review-verdict="approve"]')).toBeNull();

    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      expect(document.querySelector('[data-review-verdict="approve"]')).not.toBeNull();
    }, { timeout: 8000 });
    expect(reviewReads).toHaveBeenCalledTimes(3);
    expect(document.querySelector("[data-review-more]").hidden).toBe(false);
    expect(document.querySelector("[data-review-error]").hidden).toBe(true);
  } finally { vi.useRealTimers(); }
});

describe("when device support arrives after the page opens", () => {
  const prSupport = { ...support, pullRequests: true, comments: true };
  let reviewReads;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    reviewReads = vi.fn().mockRejectedValue(new Error("Request timed out"));
  });
  afterEach(() => { page.dispose(); vi.useRealTimers(); });

  // The cache settles on real turns, so only the retry schedule is on the fake clock.
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  async function settled(until) {
    for (let count = 0; count < 2000 && !until(); count++) await turn();
    expect(until()).toBe(true);
  }
  const retryScheduled = (reads) => settled(() => reviewReads.mock.calls.length === reads && vi.getTimerCount() === 1);
  async function idleTurns() { for (let count = 0; count < 50; count++) await turn(); }

  const supportArrives = (over = {}) => rememberReviewSupport(scope.deviceId, { reviews: { ...prSupport, ...over } });
  async function openWithoutSupport() {
    const callRpc = vi.fn((method) => method === "tasks.review.get" ? reviewReads() : new Promise(() => {}));
    page = mountTaskReviewPage(document.querySelector("#review"), { ...scope, callRpc, workspaces: () => [], task: () => ({ id: scope.taskId }) });
    await page.ready;
    await idleTurns();
    expect(reviewReads).not.toHaveBeenCalled();
  }
  async function followsSchedule(readsBefore) {
    let reads = readsBefore;
    for (const delay of COLD_REVIEW_RETRY_DELAYS_MS) {
      await retryScheduled(reads);
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(reviewReads).toHaveBeenCalledTimes(reads);
      await vi.advanceTimersByTimeAsync(1);
      await settled(() => reviewReads.mock.calls.length > reads);
      reads += 1;
    }
    await idleTurns();
    expect(reviewReads).toHaveBeenCalledTimes(reads);
    expect(vi.getTimerCount()).toBe(0);
  }

  it("keeps retrying a timed-out read on the existing schedule", async () => {
    await openWithoutSupport();
    await supportArrives();
    await followsSchedule(1);
  });

  it("offers the verdict controls once a retry succeeds", async () => {
    reviewReads.mockReset().mockRejectedValueOnce(new Error("Request timed out")).mockResolvedValue(prFixture.result);
    await openWithoutSupport();
    await supportArrives();
    await retryScheduled(1);
    await vi.advanceTimersByTimeAsync(COLD_REVIEW_RETRY_DELAYS_MS[0]);
    await painted(() => document.querySelector('[data-review-verdict="approve"]'));
    expect(reviewReads).toHaveBeenCalledTimes(2);
  });

  it("stops retrying once the page closes", async () => {
    await openWithoutSupport();
    await supportArrives();
    await retryScheduled(1);
    page.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await vi.runAllTimersAsync();
    await idleTurns();
    expect(reviewReads).toHaveBeenCalledTimes(1);
  });

  it("replaces the running retry when support changes again", async () => {
    await openWithoutSupport();
    await supportArrives();
    await retryScheduled(1);
    await supportArrives({ commits: true });
    await followsSchedule(2);
  });
});

it("updates reviewer and author names from the feed while preserving saved identities", async () => {
  const task = { id: scope.taskId, assignee: { kind: "agent", agent_id: "agent-1" },
    identities: { "agent-1": { name: "Old" }, "project-pin": { name: "Old Builder", project_role: "coordinator" } } };
  const projectKey = "review-page/proj-1";
  const pin = { id: "project-pin", project_role: "coordinator" };
  const agent = { id: "agent-1", name: "Scout", ordinal: 2 };
  const feed = () => ({
    projects: [{ projectKey, name: "Build", projectRoster: { pinned_agent_id: pin.id, agents: [pin] } }],
    items: [{ projectKey, entity_id: "run", agents: [agent] }],
  });
  const pr = prFixture.result.review;
  await mount({ ...pr, pull_request: { ...pr.pull_request, author: pin.id } }, { ...support, pullRequests: true, author: true },
    { task: () => task, projectKey, feed });
  const people = () => document.querySelector("[data-review-people]").textContent;
  expect(people()).toContain("by @Build Builder · Deciding reviewer: @Scout");
  pin.name = "Guide";
  delete agent.name;
  page.feedMoved();
  expect(people()).toContain("by @Guide · Deciding reviewer: @Agent 2");
  expect(task.identities["agent-1"].name).toBe("Old");
});
