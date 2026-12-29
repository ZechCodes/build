// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openTaskInfo } from "./taskHeaderControls.js";
import { createViewingContext } from "../src/core/viewingContext.js";
import { createAgentSelection } from "../src/core/agentSelection.js";
import { readCached, wipeCache, writeCached } from "../src/core/localCache.js";
import { readUiRecord, writeUiRecord, wipeUiRecords } from "../src/core/localUiStore.js";
import { rememberProjectChangesSupport } from "../src/core/projectChangesSupport.js";
import { rememberReviewSupport } from "../src/core/taskReviewSupport.js";
import { writeReviewRecord } from "../src/core/taskReviewCache.js";
import { writeTaskRecord, writeTasksRecord } from "../src/core/trackerCache.js";
import { directoryCacheId } from "../src/core/directoryScope.js";
import { worktreeOf } from "./gitWireFixture.js";
import { columns, task } from "./trackerWireFixture.js";
import legacyReview from "../../fixtures/api/v1/tasks.review.get.json";
import reviewFixture from "../../fixtures/api/v1/tasks.review.open.json";

const runtime = vi.hoisted(() => ({ context: null, feed: null, listeners: new Set(), capabilities: {}, failure: null }));
vi.mock("../src/core/surfaceContext.js", () => ({ surfaceContext: () => runtime.context }));
vi.mock("../src/core/taskFeed.js", async original => ({ ...await original(), subscribeFeed: fn => {
  runtime.listeners.add(fn); fn(runtime.feed); return () => runtime.listeners.delete(fn);
}, refreshFeed: async () => [] }));
vi.mock("../src/core/changeEvents.js", async original => ({ ...await original(),
  bridgeCapabilities: () => runtime.capabilities, onBridgeGreeted: () => () => {},
  watchChanges: () => ({ dispose() {} }),
}));
vi.mock("../src/core/deviceContexts.js", async original => ({ ...await original(), contextFor: () => runtime.context, routeContext: () => runtime.context,
  deviceFeedHeld: snapshot => Boolean(snapshot), deviceFeedView: snapshot => snapshot,
  captureDeviceGreeting: () => ({ epoch: "test-epoch", current: () => true }),
  whenGreeted: async (_context, send) => ({ sent: send() }),
}));
vi.mock("../src/core/deviceReconnect.js", async original => ({ ...await original(), deviceSession: () => null,
  deviceWatch: () => ({ away: () => false, reconnecting: () => false, moved: () => () => {} }),
}));
vi.mock("../src/core/projectRail.js", () => ({ mountProjectRail: () => ({ paint() {}, dispose() {} }) }));
vi.mock("../src/core/deviceNotice.js", () => ({ mountDeviceStrip: () => () => {}, mountDeviceNotice() {} }));
vi.mock("../src/core/toolbar.js", async original => ({ ...await original(),
  setToolbarVerb: paint => paint(document.querySelector("#tb-verb")), clearToolbarVerb() {},
}));
vi.mock("../src/core/shell.js", async original => ({ ...await original(), shellSelection: () => createAgentSelection(), collapseChatOverPage() {}, refineShell() {}, dropShell() {} }));

import { App } from "../src/app.js";
import { mountChanges } from "../src/views/workspaceChanges.js";
import { mountArchivedProjectLock, mountArchivedProjectView } from "../src/core/archivedProjectView.js";
import { hideCommentPop } from "../src/commentPop.js";
import { renderProject } from "../src/views/projectView.js";
import { rememberFileUploadSupport } from "../src/core/fileUploadSupport.js";
import { taskAddress } from "../src/core/taskCache.js";
import { renderTask } from "../src/views/taskView.js";
import { renderBranch } from "../src/views/branchView.js";
import { renderWorkspace } from "../src/views/workspaceView.js";
import { renderTrackerTask } from "../src/views/trackerTaskView.js";

const deviceId = "archive-device", projectId = "archive-project", taskId = "task-archive";
const address = { deviceId, entityId: "", kind: "projects" };
const source = { id: "source-1", name: "Code", path: "/work/code", is_git: true, base_branch: "main" };
const project = { id: projectId, project_id: projectId, name: "Old line", deviceId, projectKey: `${deviceId}/${projectId}`,
  archived_at: 12, environment_id: "env-1", added_sources: [source], sources: [source], path: source.path };
const scope = { deviceId, projectId, taskId };
const detail = { task: task({ id: taskId, project_id: projectId }), timeline: [] };
let callRpc;
const extraViews = [];

async function cacheProject(row) {
  await writeCached(address, [row]);
  runtime.feed = { ...runtime.feed, projects: [row] };
  runtime.listeners.forEach(fn => fn(runtime.feed));
}
beforeEach(async () => {
  await wipeCache(); await wipeUiRecords(); runtime.listeners.clear(); runtime.failure = null;
  document.body.innerHTML = '<div id="tb-verb"></div><nav id="dir-rail"></nav><main id="root"></main><aside id="agent-rail"></aside>';
  runtime.capabilities = { environments: { archive: true }, projects: { syncBase: true, syncBasePath: true }, git: { projectSources: true },
    changes: { subscriptions: true, kinds: ["state", "tasks", "git", "files"] }, tasks: { attachments: true, watching: true } };
  callRpc = vi.fn(async (method, params) => {
    if (runtime.failure?.method === method) {
      const failure = runtime.failure;
      await failure.wait;
      throw Object.assign(new Error(failure.message), { code: "project_archived" });
    }
    if (method === "project.restore") {
      // The feed may observe restore before the archive notice's own reader.
      runtime.feed = { ...runtime.feed, projects: [{ ...project, archived_at: null }] };
      runtime.listeners.forEach(fn => fn(runtime.feed));
      return { project: { ...project, archived_at: null } };
    }
    // Unanswered reads must not prevent any cached view from mounting.
    return new Promise(() => {});
  });
  runtime.context = { deviceId, rpc: callRpc, active: () => true, modelCatalog: () => ({ providers: [] }), refreshModelCatalog: async () => ({ providers: [] }),
    cacheScope: { deviceId, active: () => true, address: a => ({ deviceId, ...a }) } };
  runtime.feed = { projects: [project], workspaces: [], items: [], runs: [], pending: [], devices: {} };
  App.devices = [{ id: deviceId, name: "Device" }]; App.viewingContext = createViewingContext();
  await writeCached({ ...address, kind: "environment-support" }, { list: true, archive: true, projectRename: true, environmentRename: true, addedSources: true, bridge_epoch: "test-epoch" });
  await rememberProjectChangesSupport(deviceId, runtime.capabilities);
  await writeTasksRecord(deviceId, projectId, { tasks: [detail.task], columns: columns() });
  await writeTaskRecord(deviceId, projectId, taskId, detail);
  const entityId = directoryCacheId({ project_id: projectId, source_id: source.id, source_path: source.path });
  await writeCached({ deviceId, entityId, kind: "status" }, worktreeOf({ "a.js": "changed" }).status({ ahead: 1, behind: 1, stash_count: 1 }));
  await writeCached({ deviceId, entityId, kind: "log" }, { commits: [], more: false });
  await writeCached({ deviceId, entityId, kind: "refs" }, { refs: [{ kind: "branch", name: "main", full_ref: "refs/heads/main", current: true }, { kind: "branch", name: "other", full_ref: "refs/heads/other" }] });
  await cacheProject(project);
});
afterEach(() => { extraViews.splice(0).forEach(view => view.dispose()); hideCommentPop(); window.getSelection()?.removeAllRanges(); App.viewDispose?.(); App.viewDispose = null; });
const lockedOrDisabled = control => Boolean(control) && (control.disabled === true || control.getAttribute("aria-disabled") === "true");
async function mountProject() {
  App.route = { name: "project", deviceId, projectId, tab: "changes" };
  await renderProject();
  await vi.waitFor(() => expect(document.querySelector("[data-project-sync-base]")?.hidden).toBe(false));
}
async function mountTask(review = false) {
  if (review) {
    const fixture = review === "legacy" ? legacyReview : reviewFixture;
    const saved = { ...fixture.result.review, task_id: taskId };
    await rememberReviewSupport(deviceId, { reviews: { get: true, comments: true, pullRequests: true, reject: true,
      diff: true, commits: true, merge: true, close: true, refresh: true, complete: true } });
    await writeReviewRecord(scope, saved, 1);
  }
  App.route = { name: "trackerTask", ...scope };
  await renderTrackerTask();
  const ready = review === "legacy" ? "[data-review-close-legacy]" : "[data-review-pending]";
  await vi.waitFor(() => expect(document.querySelector(review ? ready : ".task-page-title")).not.toBeNull());
}
it("archived project view shows the banner with restore", async () => {
  await mountProject();
  await vi.waitFor(() => expect(document.querySelector("[data-project-archived]")?.textContent).toContain("Old line is archived"));
  expect(document.querySelector("[data-project-sync-base]").disabled).toBe(true);
  for (const selector of [".gtfetch", ".gtsync .btn", ".gtstash .btn", ".csbox textarea", ".csbox-actions .btn", "[data-ref]"]) {
    await vi.waitFor(() => expect(document.querySelector(selector)?.disabled, selector).toBe(true));
  }
  document.querySelector("[data-project-sync-base]").click();
  expect(callRpc.mock.calls.some(([method]) => method === "project.sync_source")).toBe(false);
  document.querySelector("[data-project-restore]").click();
  await vi.waitFor(async () => expect((await readCached(address)).value[0].archived_at).toBeNull());
  await vi.waitFor(() => expect(document.querySelector("[data-project-archived]")).toBeNull());
  expect(callRpc).toHaveBeenCalledWith("project.restore", { project_id: projectId });
  await vi.waitFor(() => expect(document.querySelector("[data-project-sync-base]").disabled).toBe(false));
});
it("keeps task search available but prevents queueing a Later task in an archived project", async () => {
  const host = document.querySelector("#root");
  host.innerHTML = '<input type="search" data-task-search><button data-later-queue="child">Queue</button>';
  extraViews.push(mountArchivedProjectLock(host, { deviceId, projectId }));
  const queue = host.querySelector("[data-later-queue]");
  await vi.waitFor(() => expect(host.dataset.projectArchiveState).toBe("archived"));
  expect(host.querySelector("[data-task-search]").disabled).toBe(false);
  expect(queue.disabled).toBe(true);
  await cacheProject({ ...project, archived_at: null });
  await vi.waitFor(() => expect(queue.disabled).toBe(false));
});

it("archived project settings lock a workspace's Done and Reclaim", async () => {
  runtime.feed.workspaces = [{
    id: "ws-1", workspace_id: "ws-1", workspaceKey: `${deviceId}/ws-1`, name: "Old work", deviceId, project_id: projectId,
    projectKey: `${deviceId}/${projectId}`, status: "ready", can_finish: true, directories: [{ ...source, source_id: source.id }],
    lifecycle: { idle: true, reclaimable: true, holds: [], tasks: [], size_bytes: 1, size_measured_at_ms: Date.now() },
  }];
  App.route = { name: "project", deviceId, projectId, tab: "settings", section: "workspaces" };
  await renderProject();
  await vi.waitFor(() => expect(document.querySelector("[data-workspace-reclaim]")?.disabled).toBe(true));
  expect(document.querySelector("[data-workspace-done]").disabled).toBe(true);
  expect(document.querySelector(".project-workspaces [data-project-archived]").textContent).toContain("is archived");
});

it("archived tasks disable mutations", async () => {
  await mountTask();
  await vi.waitFor(() => expect(document.querySelector("[data-task-status-chip]")?.disabled).toBe(true));
  const info = openTaskInfo(document.body);
  for (const selector of ["#task-status", "#task-priority", "#task-labels", "[data-task-info-assign]"]) {
    expect(info.querySelector(selector)?.disabled, selector).toBe(true);
  }
  expect(document.querySelector("[data-task-assign]").disabled).toBe(true);
  expect(document.querySelector("#task-comment").disabled).toBe(true);
  expect(callRpc.mock.calls.some(([method]) => method === "tasks.close")).toBe(false);
});

it("locks archived review actions while leaving the three reading tabs available", async () => {
  await mountTask(true);
  await vi.waitFor(() => expect(document.querySelector("[data-review-verdict=approve]")?.disabled).toBe(true));
  for (const selector of [
    "[data-review-reviewer]", "[data-review-verdict=request_changes]", "[data-review-verdict=reject]",
    "[data-review-summary]", "[data-review-comment-batch]", "[data-review-close-description]", "[data-review-close] button",
    "[data-review-repair]", "[data-pr-merge-submit]", "[data-pr-merge-push]", "[data-pr-merge-remote]", "[data-pr-merge-branch]",
    "[data-review-open-feedback]", "[data-review-open-drafts]", "[data-review-recover]", "[data-review-retry]",
  ]) {
    expect(document.querySelector(selector)?.disabled, selector).toBe(true);
  }
  for (const tab of ["comments", "commits", "changes"]) {
    expect(document.querySelector(`button[data-review-view=${tab}]`)?.disabled, tab).toBe(false);
  }
  document.querySelector("[data-review-open-feedback]").click();
  expect(document.querySelector(".task-review-dialog")).toBeNull();
  await cacheProject({ ...project, archived_at: null });
  await vi.waitFor(() => expect(document.querySelector("[data-review-verdict=approve]").disabled).toBe(false));
  expect(document.querySelector("[data-review-comment-batch]").disabled).toBe(true);
});

it("locks line comments and replies added after an archived review opens", async () => {
  const host = document.querySelector("#root");
  extraViews.push(mountArchivedProjectLock(host, { deviceId, projectId }));
  await vi.waitFor(() => expect(host.dataset.projectArchiveState).toBe("archived"));
  host.insertAdjacentHTML("beforeend", `<button data-review-comment></button>
    <button data-review-file-comment></button><button data-review-inline-reply></button>`);
  const buttons = [...host.querySelectorAll("button")];
  await vi.waitFor(() => expect(buttons.map(button => button.disabled)).toEqual([true, true, true]));
  await cacheProject({ ...project, archived_at: null });
  await vi.waitFor(() => expect(buttons.map(button => button.disabled)).toEqual([false, false, false]));
});

it("returns an open review dialog to the page lock on archive and allows review after restore", async () => {
  await cacheProject({ ...project, archived_at: null });
  await mountTask(true);
  const open = document.querySelector("[data-review-open-feedback]");
  const approve = document.querySelector("[data-review-verdict=approve]");
  await vi.waitFor(() => expect(approve.disabled).toBe(false));
  open.click();
  expect(approve.closest(".task-review-dialog")).not.toBeNull();
  await cacheProject(project);
  await vi.waitFor(() => expect(approve.disabled).toBe(true));
  expect(approve.closest("[data-review-decision]")).not.toBeNull();
  expect(open.disabled).toBe(true);
  await cacheProject({ ...project, archived_at: null });
  await vi.waitFor(() => expect(approve.disabled).toBe(false));
  expect(open.disabled).toBe(false);
});

it.each([
  ["reviewer picker", "[data-review-reviewer]", "#task-assign-scrim"],
  ["legacy close confirmation", "[data-review-close-legacy]", "#confirm-scrim", "legacy"],
  ["approval confirmation", "[data-review-verdict=approve]", "#confirm-scrim"],
  ["rejection confirmation", "[data-review-verdict=reject]", "#confirm-scrim"],
])("dismisses the %s when the project is archived", async (_name, selector, dialog, review = true) => {
  await cacheProject({ ...project, archived_at: null });
  await mountTask(review);
  const action = document.querySelector(selector);
  await vi.waitFor(() => expect(action.disabled).toBe(false));
  action.click();
  expect(document.querySelector(dialog)).not.toBeNull();
  await cacheProject(project);
  await vi.waitFor(() => expect(document.querySelector(dialog)).toBeNull());
  expect(action.disabled).toBe(true);
  expect(callRpc.mock.calls.some(([method]) => ["tasks.assign", "tasks.comment", "tasks.review.complete"].includes(method))).toBe(false);
  await cacheProject({ ...project, archived_at: null });
  await vi.waitFor(() => expect(action.disabled).toBe(false));
});

// #1661: the conversation host stands apart from the page and may hold another
// project's conversation. Its lock is its own owner's (core/shell.js), so an
// archived page leaves it alone.
it.each([
  ["project", () => mountProject(), "[data-project-sync-base]"],
  ["task", () => mountTask(), "[data-task-status-chip]"],
  ["branch", () => mountCommentingChanges(true, "branch"), ".pcx"],
  ["workspace", () => mountCommentingChanges(true, "workspace"), ".pcx"],
])("an archived %s page does not lock the conversation host", async (_name, mount, lockedControl) => {
  await mount();
  const send = document.createElement("button");
  send.className = "composer-send";
  const pressed = vi.fn();
  send.addEventListener("click", pressed);
  document.querySelector("#agent-rail").append(send);
  await vi.waitFor(() => expect(lockedOrDisabled(document.querySelector(lockedControl))).toBe(true));
  await new Promise(resolve => setTimeout(resolve, 0)); // the observer's turn
  expect(send.disabled).toBe(false);
  send.click();
  expect(pressed).toHaveBeenCalledTimes(1);
});
it("locks nothing on a page that has no surface to lock, as the rail mounts nothing there", () => {
  // The shell asks for the conversation's lock with whatever `#agent-rail` it
  // finds. A page stood without the shell (a gate, a bare test page) has none,
  // and the rail's own answer there is a mount that does nothing.
  const lock = mountArchivedProjectLock(null, { deviceId: "dev-a", projectId: "p1" });
  expect(() => lock.dispose()).not.toThrow();
});

it("project_archived refusal is shown verbatim", async () => {
  await mountProject(); // Direct archived links paint before any bridge read.
  await cacheProject({ ...project, archived_at: null });
  await vi.waitFor(() => expect(document.querySelector("[data-project-sync-base]").disabled).toBe(false));
  // A write started after restore can race another client's archive.
  const message = "Old <line> is archived; restore it first";
  let release;
  runtime.failure = { method: "project.sync_source", message, wait: new Promise(resolve => { release = resolve; }) };
  document.querySelector("[data-project-sync-base]").click();
  await vi.waitFor(() => expect(callRpc).toHaveBeenCalledWith("project.sync_source", expect.objectContaining({ project_id: projectId, source_id: source.id })));
  await cacheProject(project);
  await vi.waitFor(() => expect(document.querySelector("[data-project-archived]")).not.toBeNull());
  release();
  await vi.waitFor(() => expect(document.querySelector("[data-project-sync-error]").textContent).toBe(message));
  expect(document.querySelector("line")).toBeNull();
});

// Bare project sources have no conversation. The shared Changes view also
// reads historical run/workspace checkouts, whose real comment layer does.
async function mountCommentingChanges(archived = true, route = null) {
  await cacheProject({ ...project, archived_at: archived ? 12 : null });
  const entityId = route === "workspace" ? directoryCacheId({ workspace_id: "ws-history", source_id: source.id }) : "historical-run";
  const draftAddress = { deviceId, entityId, kind: "ui-draft", sub: "changes:inline-comments" };
  const comments = [{ id: 1, file: "a.js", lnA: 2, lnB: 2, snippet: "changed", comment: "Keep this note", side: "new" }];
  await writeUiRecord(draftAddress, { comments });
  const tree = worktreeOf({ "a.js": "changed" });
  await writeCached({ deviceId, entityId, kind: "status" }, tree.status());
  await writeCached({ deviceId, entityId, kind: "log" }, { commits: [], more: false });
  let body, view;
  if (route) {
    runtime.context.rpc = (method, params) => method === "git.diff" ? Promise.resolve(tree.diff(params)) : callRpc(method, params);
    if (route === "branch") {
      runtime.feed.items = [{ kind: "branch", deviceId, project_id: projectId, run_id: entityId, branch: "history" }];
      runtime.feed.runs = [{ deviceId, project_id: projectId, run_id: entityId, branch: "history", state: "done", goal: "Historical work" }];
      App.route = { name: "branch", deviceId, projectId, branch: "history", tab: "changes" };
      await renderBranch();
    } else {
      runtime.feed.workspaces = [{ id: "ws-history", project_id: projectId, status: "finished", directories: [{ ...source, source_id: source.id }] }];
      App.route = { name: "workspace", deviceId, projectId, workspaceId: "ws-history", sourceId: source.id, tab: "changes" };
      await renderWorkspace();
    }
    body = document.querySelector("#tabbody");
    await vi.waitFor(() => expect(body.querySelector('[data-sel="uncommitted"]')).not.toBeNull());
    body.querySelector('[data-sel="uncommitted"]').click();
  } else {
    const root = document.querySelector("#root"); body = document.createElement("section"); root.append(body);
    extraViews.push(mountArchivedProjectView(root, { deviceId, projectId, callRpc }));
    view = mountChanges(body, { scope: { run_id: entityId }, cacheScope: runtime.context.cacheScope,
      callRpc: (method, params) => method === "git.diff" ? Promise.resolve(tree.diff(params)) : callRpc(method, params),
      viewingContext: App.viewingContext,
    });
    extraViews.push(view);
  }
  await vi.waitFor(() => expect(body.querySelector("tr[data-ln]:not(.hunk) .code")).not.toBeNull());
  await vi.waitFor(() => expect(body.querySelector(".pcx")).not.toBeNull());
  body.querySelector(".diff-expand")?.click();
  await vi.waitFor(() => expect(body.querySelector(".file.capped")).toBeNull());
  return { body, draftAddress, comments, view };
}
it.each(["branch", "workspace"])("archived %s route locks real Changes gutter and selection notes and preserves saved drafts", async route => {
  const { body, draftAddress, comments } = await mountCommentingChanges(true, route);
  const code = body.querySelector("tr[data-ln]:not(.hunk) .code");
  code.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  await vi.waitFor(() => expect(body.querySelector(".dcmt")?.disabled).toBe(true));
  expect(body.querySelector(".pcx").getAttribute("aria-disabled")).toBe("true");
  expect(body.querySelector(".cscancel").disabled).toBe(true);
  body.querySelector(".dcmt").click(); code.click();
  expect(document.querySelector(".comment-pop")).toBeNull();
  body.querySelector(".pcx").click();
  body.querySelector(".pcx").onclick(); // A retained handler must also refuse.
  body.querySelector(".cscancel").click();
  const range = document.createRange(); range.selectNodeContents(code);
  range.getBoundingClientRect = () => ({ left: 0, bottom: 20 });
  window.getSelection().removeAllRanges(); window.getSelection().addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
  await new Promise(resolve => setTimeout(resolve, 400));
  expect(document.querySelector(".comment-pop")).toBeNull();
  expect((await readUiRecord(draftAddress)).value.comments).toEqual(comments);
});
it.each([false, true])("a cached archive closes a real Changes popup without saving its draft (hidden=%s)", async hidden => {
  const { body, draftAddress, comments, view } = await mountCommentingChanges(false);
  const code = body.querySelector("tr[data-ln]:not(.hunk) .code");
  code.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  body.querySelector(".dcmt").click();
  await vi.waitFor(() => expect(document.querySelector(".cp-input")).not.toBeNull());
  document.querySelector(".cp-input").value = "Cannot save after archive";
  const save = document.querySelector(".cp-save").onclick;
  if (hidden) view.setVisible(false);
  await cacheProject(project);
  await vi.waitFor(() => expect(document.querySelector("#root").getAttribute("data-project-archive-state")).toBe("archived"));
  if (hidden) view.setVisible(true);
  await vi.waitFor(() => expect(document.querySelector(".comment-pop")).toBeNull());
  save();
  expect((await readUiRecord(draftAddress)).value.comments).toEqual(comments);
});

it.each([true, false])("legacy plan route mounts the archive boundary (project in URL=%s)", async named => {
  const planId = "legacy-plan";
  await writeCached(taskAddress(deviceId, planId, "get"), {
    task_id: planId, plan_id: planId, project_id: projectId, project: project.name,
    state: "plan_review", docs_available: false, stages: [{ id: "s1", state: "planned" }],
  });
  await writeCached(taskAddress(deviceId, planId, "stages"), { stages: [{ id: "s1", title: "Historical stage", state: "planned", comments: [] }] });
  App.route = { name: "task", deviceId, id: planId, ...(named ? { projectId } : {}) };
  await renderTask();
  await vi.waitFor(() => expect(document.querySelector(".ivsplit")?.textContent).toContain("Historical stage"));
  await vi.waitFor(() => expect(document.querySelector("[data-project-archived]")?.textContent).toContain("Old line is archived"));
  expect(document.querySelector("#root").dataset.projectArchiveState).toBe("archived");
  App.viewDispose(); App.viewDispose = null;
  expect(document.querySelector("#root").hasAttribute("data-project-archive-state")).toBe(false);
});

async function mountFilesRoute(route, archived) {
  await cacheProject({ ...project, archived_at: archived ? 12 : null });
  await rememberFileUploadSupport(deviceId, { fs: { uploads: true, createDirectory: true } });
  const entityId = route === "branch" ? "historical-run" : directoryCacheId({ workspace_id: "ws-history", source_id: source.id });
  await writeCached({ deviceId, entityId, kind: "tree", sub: "" }, { path: "", entries: [{ name: "docs", kind: "dir" }] });
  if (route === "branch") {
    runtime.feed.items = [{ kind: "branch", deviceId, project_id: projectId, run_id: entityId, branch: "history" }];
    runtime.feed.runs = [{ deviceId, project_id: projectId, run_id: entityId, branch: "history", state: "done" }];
    App.route = { name: "branch", deviceId, projectId, branch: "history", tab: "files" };
    await renderBranch();
  } else {
    runtime.feed.workspaces = [{ id: "ws-history", project_id: projectId, status: "finished", directories: [{ ...source, source_id: source.id }] }];
    App.route = { name: "workspace", deviceId, projectId, workspaceId: "ws-history", sourceId: source.id, tab: "files" };
    await renderWorkspace();
  }
  await vi.waitFor(() => expect(document.querySelector('.frow[data-path="docs"]')).not.toBeNull());
  // Capability paint must finish before testing offers, even for archived rows.
  await vi.waitFor(() => expect(document.querySelector('[data-upload-action="upload"]')).not.toBeNull());
  await vi.waitFor(() => expect(document.querySelector("#root").dataset.projectArchiveState).toBe(archived ? "archived" : "active"));
  return document.querySelector('.frow[data-path="docs"]');
}
const openFileMenu = row => row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
it.each(["branch", "workspace"])("archived %s Files route omits Upload and New directory", async route => {
  const row = await mountFilesRoute(route, true); openFileMenu(row);
  expect(document.querySelector(".file-context-menu")).toBeNull();
  expect(callRpc.mock.calls.some(([method]) => method === "fs.createDirectory" || method === "fs.uploadBegin")).toBe(false);
});
it.each(["branch", "workspace"])("active %s Files route offers Upload and New directory and retires its menu on archive", async route => {
  const row = await mountFilesRoute(route, false); openFileMenu(row);
  const offered = [...document.querySelectorAll('.file-context-menu [role="menuitem"]')].map(item => item.textContent.trim());
  expect(offered).toContain("Upload files here"); expect(offered).toContain("New directory");
  await cacheProject(project);
  await vi.waitFor(() => expect(document.querySelector("#root").dataset.projectArchiveState).toBe("archived"));
  await vi.waitFor(() => expect(document.querySelector(".file-context-menu")).toBeNull());
  openFileMenu(row);
  expect(document.querySelector(".file-context-menu")).toBeNull();
  await cacheProject({ ...project, archived_at: null });
  await vi.waitFor(() => expect(document.querySelector("#root").dataset.projectArchiveState).toBe("active"));
  openFileMenu(row);
  expect(document.querySelector(".file-context-menu").textContent).toContain("Upload files here");
  expect(document.querySelector(".file-context-menu").textContent).toContain("New directory");
});
