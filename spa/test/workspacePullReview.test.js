// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const observation = vi.hoisted(() => ({ writer: null, contextRead: null }));
vi.mock("../src/core/taskReviewDrafts.js", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, watchReviewCreateDraft(...args) {
    observation.writer = actual.watchReviewCreateDraft(...args);
    return observation.writer;
  } };
});
vi.mock("../src/core/workspaceReviewState.js", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, readWorkspaceReviewContext(...args) {
    observation.contextRead = actual.readWorkspaceReviewContext(...args);
    return observation.contextRead;
  } };
});

import { readCached, wipeCache, writeCached } from "../src/core/localCache.js";
import { wipeUiRecords, readUiRecord } from "../src/core/localUiStore.js";
import { rememberReviewSupport } from "../src/core/taskReviewSupport.js";
import { reviewCreateDraftAddress } from "../src/core/taskReviewDrafts.js";
import { formatReviewSinceNote, pendingReviewText } from "../src/core/workspaceReviewState.js";
import { writeTaskRecord, writeTasksRecord, taskRecord } from "../src/core/trackerCache.js";
import { directoryCacheId } from "../src/core/directoryScope.js";
import { workspaceScope } from "../src/core/workspaceModel.js";
import { reviewAddress, writeReviewRecord, writeReviewReply } from "../src/core/taskReviewCache.js";
import { mountWorkspaceReviewEntry } from "../src/core/workspaceReviewEntry.js";
import opened from "../../fixtures/api/v1/tasks.review.open.json";
import pushed from "../../fixtures/api/v1/tasks.review.push.json";
import { called, painted } from "./waits.js";

const scope = { deviceId: "pull-device", projectId: "proj-1", workspaceId: "workspace-1" };
const workspaceAddress = { deviceId: scope.deviceId, entityId: "", kind: "workspaces" };
const workspace = { id: scope.workspaceId, project_id: scope.projectId, name: "Work", directories: [
  { id: "dir-api", source_id: "source-api", name: "API", is_git: true, base_branch: "main", branch: "review/1-api" },
  { id: "dir-notes", source_id: "source-notes", name: "Notes", is_git: false },
] };
let entry;
beforeEach(async () => {
  observation.writer = null; observation.contextRead = null;
  await wipeCache(); await wipeUiRecords();
  document.body.innerHTML = '<div id="entry"></div>';
  await writeCached(workspaceAddress, [workspace]);
});
afterEach(() => entry?.dispose());
const enable = (extra = {}) => rememberReviewSupport(scope.deviceId, { reviews: { get: true, snapshot: true, pullRequests: true, open: true, push: true, forTask: true, ...extra } });
const mount = (callRpc = vi.fn()) => { entry = mountWorkspaceReviewEntry(document.querySelector("#entry"), { ...scope, callRpc }); return callRpc; };
const openForm = async () => {
  await painted(() => document.querySelector("[data-workspace-review]"));
  document.querySelector("[data-workspace-review]").click();
  // The form wires its submit, then lifts the hydration freeze in the same turn.
  await painted(() => typeof document.querySelector("[data-review-create-form]")?.onsubmit === "function");
};
const type = (selector, value) => { const field = document.querySelector(selector); field.value = value; field.dispatchEvent(new Event("input", { bubbles: true })); };

it("requires exact Request review capabilities, without snapshot fallback or render RPC", async () => {
  await enable({ pullRequests: false }); const rpc = mount();
  await painted(() => document.querySelector("#entry")?.textContent.includes("Update the bridge to request reviews"));
  expect(document.querySelector("[data-workspace-review]")).toBeNull();
  await enable();
  await painted(() => document.querySelector("#entry")?.textContent.includes("Request review"));
  expect(rpc).not.toHaveBeenCalled();
});

it("uses the single form for folder-only workspaces without a snapshot fallback", async () => {
  await enable();
  await writeCached(workspaceAddress, [{ ...workspace, directories: [workspace.directories[1]] }]);
  const rpc = mount(); await openForm();
  expect(document.querySelector("[data-review-task]")).toBeNull();
  type("[data-review-title]", "Review live files");
  document.querySelector("[data-open-review-submit]").click();
  expect(document.querySelector("[data-review-form-error]").textContent).toContain("include at least one Git directory");
  expect(rpc).not.toHaveBeenCalled();
});

it("offers You and existing project agents and preselects the linked eligible work task", async () => {
  await enable();
  await writeCached({ deviceId: scope.deviceId, entityId: "", kind: "projects" }, [{ id: scope.projectId, entity_id: "project-owner", name: "Build" }]);
  await writeCached({ deviceId: scope.deviceId, entityId: "", kind: "project-agents-support" }, { projectWorkers: true });
  await writeCached({ deviceId: scope.deviceId, entityId: "project-owner", kind: "project-agents" }, {
    entity_id: "project-owner", pinned_agent_id: "pinned", agents: [{ id: "pinned", name: "Lead" }, { id: "worker", name: "API reviewer", project_role: "worker" }],
  });
  await writeTasksRecord(scope.deviceId, scope.projectId, { tasks: [
    { id: "closed", number: 1, title: "Closed", state: "closed", links: { workspace_ids: [scope.workspaceId] } },
    { id: "review", number: 2, title: "Review", state: "open", review_summary: { mode: "snapshot" }, links: { workspace_ids: [scope.workspaceId] } },
    { id: "work", number: 3, title: "Export CSV", state: "open", links: { workspace_ids: [scope.workspaceId] } },
    { id: "foreign", number: 4, title: "Foreign", project_id: "other", state: "open" },
  ] });
  const rpc = mount(vi.fn(async () => { throw new Error("Unavailable"); })); await openForm();
  const reviewer = document.querySelector("#review-create-assignee");
  expect(reviewer.value).toBe("user");
  expect([...reviewer.options].map((option) => option.value)).toEqual(["user", "project_agent", "agent:worker"]);
  const task = document.querySelector("[data-review-for-task]");
  expect(task.value).toBe("work");
  expect([...task.options].map((option) => option.value)).toEqual(["", "work"]);
  reviewer.value = "agent:worker"; reviewer.dispatchEvent(new Event("change", { bubbles: true }));
  type("[data-review-title]", "Review CSV"); document.querySelector("[data-open-review-submit]").click();
  await called(rpc);
  expect(rpc.mock.calls[0][1]).toMatchObject({ for_task_id: "work", reviewer: { kind: "agent", agent_id: "worker" } });
});

it("sends a user reviewer and omits work task without its independent capability", async () => {
  await enable({ forTask: false });
  await writeTasksRecord(scope.deviceId, scope.projectId, { tasks: [{ id: "work", number: 3, title: "Export CSV", state: "open", links: { workspace_ids: [scope.workspaceId] } }] });
  const rpc = mount(vi.fn(async () => { throw new Error("Unavailable"); })); await openForm();
  expect(document.querySelector("[data-review-for-task]")).toBeNull();
  type("[data-review-title]", "Review CSV"); document.querySelector("[data-open-review-submit]").click();
  await called(rpc);
  expect(rpc.mock.calls[0][1].reviewer).toEqual({ kind: "user" });
  expect(rpc.mock.calls[0][1]).not.toHaveProperty("for_task_id");
});

it("preselects a linked task outside the catalogue from bounded query pages and loads more choices", async () => {
  await enable({ taskChoices: true, linkedTaskChoices: true });
  await writeTasksRecord(scope.deviceId, scope.projectId, { tasks: [{ id: "newer", number: 1000, title: "Recent", state: "open" }] });
  const linked = { id: "linked-old", number: 1, title: "Old linked work", state: "open", matched_memberships: { linked_workspace_id: scope.workspaceId } };
  const rpc = mount(vi.fn(async (method, params) => {
    expect(method).toBe("tasks.list");
    if (params.linked_workspace_id) return { summary: true, basis: "choices", tasks: [linked] };
    return params.cursor ? { summary: true, basis: "choices", tasks: [{ id: "older", number: 2, title: "Older choice", state: "open" }] }
      : { summary: true, basis: "choices", tasks: [{ id: "recent", number: 500, title: "Recent choice", state: "open" }], next_cursor: "next-page" };
  }));
  await openForm();
  await painted(() => document.querySelector("[data-review-for-task]")?.value === "linked-old");
  await vi.waitFor(() => expect(document.querySelector("[data-review-tasks-more]")?.disabled).toBe(false));
  expect(document.querySelector("[data-review-tasks-more]").hidden).toBe(false);
  document.querySelector("[data-review-tasks-more]").click();
  await painted(() => [...(document.querySelector("[data-review-for-task]")?.options || [])].some((option) => option.value === "older"));
  expect(rpc).toHaveBeenCalledWith("tasks.list", { project_id: scope.projectId, summary: true, state: "open", linked_workspace_id: scope.workspaceId, limit: 100 });
  expect(rpc).toHaveBeenCalledWith("tasks.list", { project_id: scope.projectId, summary: true, state: "open", limit: 100, cursor: "next-page" });
  expect(document.querySelector("[data-review-for-task]").value).toBe("linked-old");
});

it("keeps legacy snapshot tasks available when requesting a replacement", async () => {
  await enable();
  await writeTasksRecord(scope.deviceId, scope.projectId, { tasks: [{ id: "legacy", number: 1, title: "Snapshot task", state: "open" }] });
  await writeReviewRecord({ ...scope, taskId: "legacy" }, { task_id: "legacy", mode: "snapshot", version: 1, snapshots: [] }, 1);
  mount(); await openForm();
  expect([...document.querySelector("[data-review-for-task]").options].map((option) => option.value)).toContain("legacy");
});

it("previews committed sources and restores the exact submitted opening after failure", async () => {
  await enable(); const rpc = mount(vi.fn(async () => { throw new Error("Unavailable"); }));
  await openForm();
  expect([...document.querySelector("#review-create-assignee").options].map((option) => option.value)).not.toContain("new_workspace");
  expect(document.querySelector("#review-create-assignee").textContent).not.toContain("New agent…");
  expect(document.querySelector("#review-create-assignee").classList.contains("create-picker")).toBe(false);
  type("[data-review-title]", "Add CSV export");
  type("[data-review-description]", "Review the exports");
  expect(document.querySelector("[role=dialog]").textContent).toContain("review/<number>-add-csv-export");
  expect(document.querySelector("[role=dialog]").textContent).toContain("Only committed changes are included.");
  expect(document.querySelector("[role=dialog]").textContent).toContain("Live");
  document.querySelector("[data-open-review-submit]").click();
  await called(rpc);
  expect(rpc).toHaveBeenCalledOnce();
  await painted(() => document.querySelector("[role=alert]")?.textContent.includes("Unavailable"));
  const request = rpc.mock.calls[0][1];
  expect(request).toMatchObject({ workspace_id: scope.workspaceId, title: "Add CSV export", description: "Review the exports", bases: [{ directory_id: "dir-api", branch: "main" }] });
  const draft = (await readUiRecord(reviewCreateDraftAddress(scope))).value;
  expect(draft.request_id).toBe(request.request_id);
  await entry.dispose(); document.body.innerHTML = '<div id="entry"></div>'; mount(rpc);
  await openForm();
  expect(document.querySelector("[data-review-title]").value).toBe("Add CSV export");
  expect(rpc).toHaveBeenCalledOnce();
  document.querySelector("[data-open-review-submit]").click();
  await called(rpc, () => rpc.mock.calls.length >= 2);
  expect(rpc).toHaveBeenCalledTimes(2);
  expect(rpc.mock.calls[1][1]).toEqual(request);
});

it("keeps a base field's focus and caret through draft readback", async () => {
  await enable(); mount(); await openForm();
  const selector = '[data-review-base="dir-api"]';
  document.querySelector(selector).focus(); type(selector, "release");
  document.querySelector(selector).setSelectionRange(3, 3);
  await observation.writer.flush();
  expect(document.activeElement).toBe(document.querySelector(selector));
  expect(document.activeElement.selectionStart).toBe(3);
});

it("formats reviewed snapshot notes without guessing an ancestry count", () => {
  expect(formatReviewSinceNote({ head: "new", reviewedHead: "old" })).toBe("Changed since your last review");
  expect(formatReviewSinceNote({ head: "new", reviewedHead: "old", rewritten: true })).toBe("History rewritten since your last review");
  expect(formatReviewSinceNote({ head: "same", reviewedHead: "same" })).toBe("");
  expect(formatReviewSinceNote({ head: "new" })).toBe("");
  expect(formatReviewSinceNote({ count: 2 })).toBe("2 commits since your last review");
  expect(formatReviewSinceNote({ count: 1, head: "new", reviewedHead: "old" })).toBe("1 commit since your last review");
  expect(formatReviewSinceNote({ count: 0, head: "same", reviewedHead: "same" })).toBe("");
  expect(pendingReviewText({ sync: { pending_commits: 3 }, binding: {} })).toBe("3 commits not pushed to review");
  expect(pendingReviewText({ sync: { pending_commits: 1 }, binding: {} })).toBe("1 commit not pushed to review");
});

it("shows cached pending commits and publishes the pinned source to its bound destination", async () => {
  await enable();
  const pending = { ...pushed.result.sync[0], revision: 4, pending_commits: 1, working_head: "3".repeat(40), health: "pending" };
  await writeReviewReply({ ...scope, taskId: "task-1" }, { ...opened.result, sync: [pending] }, 1);
  const rpc = mount(vi.fn(async () => pushed.result));
  await painted(() => document.querySelector("[data-review-link]"));
  expect(document.querySelector("#entry").textContent).toContain("1 commit not pushed to review");
  document.querySelector('[data-review-push="dir-api"]').click();
  // The Push form draws first and paints its pins once its draft is read; the
  // press is wired in that same turn.
  await painted(() => typeof document.querySelector("[data-push-review-submit]")?.onclick === "function");
  expect(document.querySelector("[role=dialog]").textContent).toContain("build-review-api");
  expect(document.querySelector("[role=dialog]").textContent).toContain("refs/heads/review/1-api");
  document.querySelector("[data-push-review-submit]").click();
  await called(rpc);
  expect(rpc).toHaveBeenCalledOnce();
  expect(rpc).toHaveBeenCalledWith("tasks.review.push", { task_id: "task-1", expected_version: 1, sources: [{ directory_id: "dir-api", expected_head: pending.working_head, expected_received_head: pending.received_head }] });
  expect((await readCached(reviewAddress({ ...scope, taskId: "task-1" })))).toBeDefined();
});

it("pins the newest cached heads when a commit amendment leaves the pending label unchanged", async () => {
  await enable();
  const pending = { ...pushed.result.sync[0], revision: 4, pending_commits: 1, working_head: "3".repeat(40), health: "pending" };
  const actionScope = { ...scope, taskId: "task-1" };
  await writeReviewReply(actionScope, { ...opened.result, sync: [pending] }, 1);
  mount(vi.fn(async () => { throw new Error("Unavailable"); }));
  await painted(() => document.querySelector('[data-review-push="dir-api"]'));
  const previousRead = observation.contextRead;
  await writeReviewReply(actionScope, { review: { ...opened.result.review, version: 2 }, sync: [{ ...pending, revision: 5, working_head: "4".repeat(40) }] }, 2);
  expect(observation.contextRead).not.toBe(previousRead);
  // The cache listener registered its paint continuation on this read first.
  await observation.contextRead;
  document.querySelector('[data-review-push="dir-api"]').click();
  // The Push form draws first and paints its pins once its draft is read; the
  // press is wired in that same turn.
  await painted(() => typeof document.querySelector("[data-push-review-submit]")?.onclick === "function");
  expect(document.querySelector("[data-push-review-pins]").textContent).toContain("Review version 2");
  expect(document.querySelector("[data-push-review-pins]").textContent).toContain("4".repeat(40));
});

it("links the bound PR while on another branch and switches without publishing unrelated HEAD", async () => {
  await enable(); await writeCached(workspaceAddress, [{ ...workspace, directories: [{ ...workspace.directories[0], branch: "other-work" }] }]);
  await writeReviewReply({ ...scope, taskId: "task-1" }, { ...opened.result, sync: pushed.result.sync }, 1);
  const rpc = mount(vi.fn(async () => ({})));
  await painted(() => document.querySelector("[data-review-switch]"));
  expect(document.querySelector("[data-review-link]")).not.toBeNull();
  expect(document.querySelector('[data-review-push="dir-api"]')).toBeNull();
  document.querySelector("[data-review-switch]").click();
  await called(rpc);
  expect(rpc).toHaveBeenCalledOnce();
  expect(rpc.mock.calls[0]).toEqual(["git.checkout_ref", { workspace_id: "workspace-1", source_id: "source-api", full_ref: "refs/heads/review/1-api" }]);
});

it("offers switching back for a cached detached checkout without offering Push", async () => {
  await enable();
  await writeReviewReply({ ...scope, taskId: "task-1" }, { ...opened.result, sync: pushed.result.sync }, 1);
  const entityId = directoryCacheId(workspaceScope(scope.workspaceId, "source-api", workspace));
  await writeCached({ deviceId: scope.deviceId, entityId, kind: "refs" }, { current: { kind: "detached", commit: "3".repeat(40) } });
  mount();
  await painted(() => document.querySelector("[data-review-switch]"));
  expect(document.querySelector('[data-review-push="dir-api"]')).toBeNull();
});

it("suppresses publication when a newer cached workspace summary closes the PR", async () => {
  await enable();
  await writeReviewReply({ ...scope, taskId: "task-1" }, { ...opened.result, sync: pushed.result.sync }, 1);
  await writeCached(workspaceAddress, [{ ...workspace, active_review: { task_id: "task-1", workspace_id: scope.workspaceId, version: 2, status: "closed" } }]);
  mount();
  await painted(() => document.querySelector("[data-review-link]"));
  expect(document.querySelector(".workspace-review-badge").textContent).toBe("Closed");
  expect(document.querySelector("[data-review-push]")).toBeNull();
});

it("renders changed and rewritten notes against the user's cached reviewed snapshot", async () => {
  await enable();
  const actionScope = { ...scope, taskId: "task-1" };
  await writeTaskRecord(scope.deviceId, scope.projectId, "task-1", taskRecord(opened.result.task, [
    { type: "comment", author: { kind: "user" }, opinion: { snapshot_id: "snapshot-1", verdict: "approve" } },
  ]));
  await writeReviewReply(actionScope, { ...opened.result, sync: pushed.result.sync }, 1);
  mount();
  await painted(() => document.querySelector("[data-review-link]"));
  expect(document.querySelector("#entry").textContent).not.toContain("since your last review");
  const next = { ...opened.result.review.snapshots[0], id: "snapshot-2", number: 2,
    directories: opened.result.review.snapshots[0].directories.map((directory) => ({ ...directory, head: "4".repeat(40) })) };
  const review = { ...opened.result.review, version: 2, snapshots: [opened.result.review.snapshots[0], next] };
  await writeReviewReply(actionScope, { review }, 2);
  await painted(() => document.querySelector("#entry")?.textContent.includes("Changed since your last review"));
  await writeReviewReply(actionScope, { review: { ...review, version: 3, snapshots: [review.snapshots[0], { ...next,
    publication: { reason: "received", directories: [{ directory_id: "dir-api", rewritten: true }] } }] } }, 3);
  await painted(() => document.querySelector("#entry")?.textContent.includes("History rewritten since your last review"));
});

it("renders the bridge's exact count only when it was taken against the user's cached reviewed snapshot", async () => {
  await enable();
  const actionScope = { ...scope, taskId: "task-1" };
  await writeTaskRecord(scope.deviceId, scope.projectId, "task-1", taskRecord(opened.result.task, [
    { type: "comment", author: { kind: "user" }, opinion: { snapshot_id: "snapshot-1", verdict: "approve" } },
  ]));
  const next = { ...opened.result.review.snapshots[0], id: "snapshot-2", number: 2,
    directories: opened.result.review.snapshots[0].directories.map((directory) => ({ ...directory, head: "4".repeat(40) })) };
  const review = { ...opened.result.review, version: 2, snapshots: [opened.result.review.snapshots[0], next] };
  const counted = { ...pushed.result.sync[0], revision: 4, reviewed_snapshot_id: "snapshot-1", commits_since_review: 2,
    snapshot_head: "4".repeat(40), received_head: "5".repeat(40) };
  await writeReviewReply(actionScope, { review, sync: [counted] }, 2);
  mount();
  await vi.waitFor(() => expect(document.querySelector("#entry").textContent).toContain("2 commits since your last review"));
  await writeReviewReply(actionScope, { review: { ...review, version: 3 }, sync: [{ ...counted, revision: 5, reviewed_snapshot_id: "snapshot-0" }] }, 3);
  // Both directories fall back to the qualitative note; neither keeps the stale count.
  await vi.waitFor(() => expect(document.querySelector("#entry").textContent.split("Changed since your last review")).toHaveLength(3));
  expect(document.querySelector("#entry").textContent).not.toContain("commits since your last review");
  await writeReviewReply(actionScope, { review: { ...review, version: 4 }, sync: [{ ...counted, revision: 6, commits_since_review: undefined, rewritten_since_review: true }] }, 4);
  await vi.waitFor(() => expect(document.querySelector("#entry").textContent).toContain("History rewritten since your last review"));
});

it("retains a submitted opening for explicit recovery after its PR arrives in the cache", async () => {
  await enable();
  const rpc = mount(vi.fn(async () => { throw new Error("Lost reply"); }));
  await openForm(); type("[data-review-title]", "Retry review");
  document.querySelector("[data-open-review-submit]").click();
  await called(rpc);
  expect(rpc).toHaveBeenCalledOnce();
  await painted(() => document.querySelector("[role=alert]")?.textContent.includes("Lost reply"));
  await entry.dispose(); document.body.innerHTML = '<div id="entry"></div>';
  await writeReviewReply({ ...scope, taskId: "task-1" }, opened.result, 1); mount(rpc);
  await painted(() => document.querySelector("[data-workspace-review]")?.textContent.includes("Resume opening"));
  expect(document.querySelector("[data-review-link]")).not.toBeNull();
  expect(rpc).toHaveBeenCalledOnce();
  await openForm();
  expect(document.querySelector("[data-review-title]").value).toBe("Retry review");
  document.querySelector("[data-review-form-cancel]").click();
  await enable({ open: false });
  await painted(() => document.querySelector("[data-workspace-review]") === null);
  expect(document.querySelector("[data-workspace-review]")).toBeNull();
});

it("prefills a legacy review task explicitly when requesting its replacement", async () => {
  await enable();
  await writeTasksRecord(scope.deviceId, scope.projectId, { tasks: [{ id: "legacy-task", number: 3, title: "Retained legacy review", state: "open", legacy_review: true }] });
  await writeReviewRecord({ ...scope, taskId: "legacy-task" }, { task_id: "legacy-task", mode: "snapshot", snapshots: [], version: 1 }, 1);
  const { openWorkspaceReview } = await import("../src/core/workspaceReviewEntry.js");
  const modal = await openWorkspaceReview({ ...scope, forTaskId: "legacy-task", callRpc: vi.fn() });
  expect(document.querySelector('[data-review-for-task]').value).toBe("legacy-task");
  expect(document.querySelector('[data-review-for-task]').selectedOptions[0].textContent).toContain("Retained legacy review");
  await modal.close();
});
