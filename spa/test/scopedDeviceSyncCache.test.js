import { beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { deviceRecord, deviceRecords, projectOwnerRecords } from "./fixtures/deviceSync.js";
import { lifecycleView } from "../src/core/workspaceLifecycle.js";
import { workspaceStatusText } from "../src/core/workspaceModel.js";

let cache, sync, mutations;
const deviceId = "synthetic-device", scope = { kind: "device" };
const address = (kind, entityId = "", sub = "") => ({ deviceId, entityId, kind, sub });
const raw = async (kind, entityId = "", sub = "") => (await cache.readCached(address(kind, entityId, sub)))?.value;
const response = (cursor = "cursor-1") => ({ status: "ok", scope, incarnation: "incarnation", cursor, head: "2", watermark: "1", bridge_epoch: "epoch", consistency: "leased", lease: { id: "lease-1", expires_at_ms: 1793534700000 } });
const create = (options = {}) => sync.createScopedDeviceSyncCache({ deviceId, scope, bridgeIdentity: deviceId, ...options });
const publish = async (writer, records, options = {}) => writer.publish({ records, capture: await writer.capture(), response: response(), ...options });

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory(); globalThis.IDBKeyRange = IDBKeyRange;
  cache = await import("../src/core/localCache.js");
  sync = await import("../src/core/scopedDeviceSyncCache.js");
  mutations = await import("../src/core/taskMutationFence.js");
});

it("projects every rendered device family into the ordinary inbox and directory caches atomically", async () => {
  const writer = create();
  expect(await publish(writer, deviceRecords(), { snapshot: true })).toBe(true);
  expect(await raw("projects")).toMatchObject([{ id: "proj-1", projectKey: "synthetic-device/proj-1", sources: [{ id: "source-1" }] }]);
  expect(await raw("device-projects")).toMatchObject([{ project_id: "proj-1", sources: [{ id: "source-1" }] }]);
  expect(await raw("workspaces")).toMatchObject([{ id: "workspace-1", entity_id: "owner-1", directories: [{ id: "dir-1", branch: "synthetic" }], lifecycle: { size_bytes: 200 } }]);
  expect(await raw("row", "owner-1")).toMatchObject({ entity_id: "owner-1", agents: [{ id: "agent-1", unread_count: 2 }] });
  expect((await raw("feed")).items).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "capture", capture_id: "capture-1", title: "Synthetic capture" })]));
  expect(await raw("tracker-summary", "proj-1", "task-1")).toMatchObject({ task: { id: "task-1", title: "Synthetic task", watched: true } });
  expect(await raw("user-session")).toMatchObject({ last_activity_ms: 1793534400000 });
  expect((await raw("workspaces"))[0].retained_last_activity_ms).toBe(1793534300000);
  expect(await raw("archive")).toMatchObject({ items: [{ worktree_id: "archive-1", title: "Synthetic archive" }] });
  expect(await writer.readCursor()).toMatchObject({ cursor: "cursor-1", appliedHead: "1" });
});

it("publishes identities in the established summary-query consumer shape", async () => {
  const writer = create(); await publish(writer, deviceRecords(), { snapshot: true });
  const summaries = await import("../src/core/taskSummaryCache.js");
  const place = { deviceId, projectId: "proj-1" };
  await cache.writeCached(summaries.summaryQueryAddress(place, {}), { ids: ["task-1"], identity_ids: ["agent-1"], complete: true });
  expect((await summaries.readSummaryQuery(place, {})).identities["agent-1"]).toMatchObject({ agent_id: "agent-1", name: "Synthetic agent" });
});

it("identity role updates retain held runtime availability and hydrate the paired agent's known workspace link", async () => {
  const writer = create(); await publish(writer, deviceRecords(), { snapshot: true });
  const target = address("tracker-summary-identity", "proj-1", "agent-1");
  await cache.writeCached(target, { identity: { agent_id: "agent-1", name: "Held name", workspace_id: "workspace-1", available: true }, read_order: 1 });
  const identity = deviceRecords().find((record) => record.kind === "identity");
  expect(await publish(writer, [{ ...identity, revision: "2" }], { expectedCursor: "cursor-1", response: response("identity-role") })).toBe(true);
  expect((await cache.readCached(target)).value.identity).toMatchObject({ name: "Synthetic agent", project_role: null, available: true, workspace_id: "workspace-1" });
  const rawIdentity = (await cache.readCached(address("sync-device-record", "", JSON.stringify(["identity", "agent-1"])))).value;
  expect(rawIdentity.row.workspace_id).toBeNull();
  expect(Object.hasOwn(rawIdentity.row, "available")).toBe(false);
});

it("device agent publication uses the explicit later-ordinal coordinator pin and persisted roles", async () => {
  const writer = create();
  const rosterAddress = address("project-agents", "project-owner");
  await cache.writeCached(rosterAddress, { entity_id: "project-owner", pinned_agent_id: "worker", agents: [] });
  await cache.writeCached(address("project-agents-support"), { projectWorkers: true });
  expect(await publish(writer, [...deviceRecords(), ...projectOwnerRecords()], { snapshot: true })).toBe(true);
  expect(await raw("project-agents", "project-owner")).toMatchObject({ pinned_agent_id: "coordinator", agents: [
    { id: "worker", project_role: "worker" }, { id: "coordinator", project_role: "coordinator" },
  ] });
  const { cachedFeedView } = await import("../src/core/cachedRows.js");
  const { projectAgentEntries } = await import("../src/core/inboxProjectAgent.js");
  const view = await cachedFeedView(deviceId);
  expect(projectAgentEntries(view.projects, view.items)[0].name).toBe("Coordinator");
  expect(await raw("project-agents", "owner-1")).toBeUndefined();
});

it.each([null, "missing"])("a %s project pin never falls back to the first worker", async (pin) => {
  const writer = create();
  await cache.writeCached(address("project-agents-support"), { projectWorkers: true });
  await publish(writer, [...deviceRecords(), ...projectOwnerRecords({ pin })], { snapshot: true });
  const roster = await raw("project-agents", "project-owner");
  expect(roster.pinned_agent_id).toBe(pin);
  const { cachedFeedView } = await import("../src/core/cachedRows.js");
  const { projectAgentEntries } = await import("../src/core/inboxProjectAgent.js");
  const view = await cachedFeedView(deviceId);
  expect(projectAgentEntries(view.projects, view.items)[0].name).toBe("Synthetic project");
});

it("null roles remain null even when an owner has an explicit pin", async () => {
  const writer = create();
  await publish(writer, [...deviceRecords(), ...projectOwnerRecords({ roles: false })], { snapshot: true });
  expect((await raw("project-agents", "project-owner")).agents.map((agent) => agent.project_role)).toEqual([null, null]);
});

const legacyUnlinkedOwner = () => {
  const records = projectOwnerRecords({ pin: null, roles: false }).filter((record) => record.key !== "coordinator");
  return records.map((record) => {
    const row = { ...record.row, owner_id: "legacy-owner" };
    if (record.kind === "agent") Object.assign(row, { id: "legacy-agent", conversation_id: "legacy-agent" });
    if (record.kind === "identity") Object.assign(row, { agent_id: "legacy-agent" });
    return deviceRecord(record.kind, record.kind === "owner_session" ? "legacy-owner" : "legacy-agent", row);
  });
};

async function seedLegacySnapshotMembership() {
  const task = deviceRecords().find((record) => record.kind === "inbox_task").row;
  const ghost = { ...task, id: "legacy-inbox-task", title: "Legacy watched task" };
  const outside = { ...task, id: "outside-task", watched: false, title: "Independent whole-list task" };
  const oldProject = { id: "legacy-project", project_id: "legacy-project", name: "Removed project", entity_id: "legacy-project-owner" };
  const current = { id: "proj-1", project_id: "proj-1", entity_id: "project-owner", compaction_thresholds: { codex: 12345 } };
  const ownerless = { id: "proj-2", project_id: "proj-2", entity_id: "ghost-owner-p2" };
  const agent = deviceRecords().find((record) => record.kind === "agent").row;
  const oldOwner = { kind: "branch", entity_id: "legacy-owner", run_id: "legacy-owner", project_id: "legacy-project", workspace_id: "legacy-workspace",
    agents: [{ ...agent, owner_id: "legacy-owner", id: "legacy-agent", conversation_id: "legacy-agent", thread_id: "legacy-thread" }] };
  const oldCapture = { kind: "capture", capture_id: "legacy-capture", title: "Removed capture" };
  const archiveOutside = [
    { kind: "task", task_id: "archived-task", worktree_id: null, title: "Historical plan" },
    { kind: "workspace", workspace_id: "archived-workspace", worktree_id: null, title: "Finished workspace" },
    { kind: "branch", run_id: "archived-run", worktree_id: "linked-worktree", title: "Historical run with worktree facts" },
  ];
  const puts = [
    [address("projects"), [oldProject, current, ownerless]],
    [address("device-projects"), [oldProject, { ...current, compaction_thresholds: { codex: 24680 } }, ownerless]],
    [address("workspaces"), [{ id: "legacy-workspace", project_id: "legacy-project", entity_id: "legacy-owner" },
      { id: "workspace-1", project_id: "proj-1", work_summary: "Held runtime", lifecycle: { idle: true, holds: ["dirty"], reclaimable: false } }]],
    [address("project-settings", "legacy-project"), { project_id: "legacy-project", compaction_thresholds: { codex: 99999 } }],
    [address("project-settings", "proj-1"), { project_id: "proj-1", compaction_thresholds: { codex: 67890 } }],
    [address("row", "legacy-owner"), oldOwner],
    [address("row", "ghost-owner-p2"), { kind: "project", entity_id: "ghost-owner-p2", project_id: "proj-2", agents: [] }],
    [address("project-agents", "legacy-project-owner"), { entity_id: "legacy-project-owner", pinned_agent_id: null, agents: [] }],
    [address("project-agents", "ghost-owner-p2"), { entity_id: "ghost-owner-p2", pinned_agent_id: null, agents: [] }],
    [address("feed"), { items: [oldCapture, oldOwner, { kind: "tracker_task", task_id: ghost.id, project_id: "proj-1" }], runs: [oldOwner],
      plans: [{ kind: "task", task_id: "legacy-plan" }], externalWorktrees: [{ kind: "worktree", worktree_id: "legacy-external" }],
      external_worktrees: [{ kind: "worktree", worktree_id: "legacy-snake-external" }], pending: [{ workspace_id: "legacy-pending" }] }],
    [address("archive"), { items: [{ kind: "branch", worktree_id: "legacy-archive", title: "Removed worktree" }, ...archiveOutside] }],
    [address("user-session"), { session_started_ms: 10, last_activity_ms: 20, previous_session_ended_ms: 1, now_ms: 30, gap_ms: 21600000 }],
    [address("tracker-tasks", "proj-1"), { tasks: [ghost, outside] }],
    [address("tracker-summary", "proj-1", ghost.id), { task: ghost }],
    [address("tracker-task", "proj-1", ghost.id), { task: { ...ghost, body: "Keep independent task body" }, timeline: [{ id: "event-1", body: "Keep timeline" }], has_more: false }],
    [{ ...address("projects"), deviceId: "other-device" }, [{ id: "other-project", name: "Other device" }]],
  ];
  await Promise.all(puts.map(([target, value]) => cache.writeCached(target, value)));
  return archiveOutside;
}

function completeSnapshotRecords() {
  const records = [...deviceRecords(), ...projectOwnerRecords()];
  records.find((record) => record.kind === "badge").row.projects = 2;
  const project = records.find((record) => record.kind === "project");
  records.push(deviceRecord("project", "proj-2", { ...project.row, id: "proj-2", project_id: "proj-2", name: "Ownerless project", path: "/synthetic/Ownerless project" }));
  return records;
}

async function expectLegacyMembershipGone({ empty, archiveOutside }) {
  expect((await raw("projects")).map((project) => project.id)).toEqual(empty ? [] : ["proj-1", "proj-2"]);
  expect((await raw("device-projects")).map((project) => project.id)).toEqual(empty ? [] : ["proj-1", "proj-2"]);
  expect((await raw("workspaces")).map((workspace) => workspace.id)).toEqual(empty ? [] : ["workspace-1"]);
  for (const owner of ["legacy-owner", "ghost-owner-p2"]) expect(await raw("row", owner)).toBeUndefined();
  for (const owner of ["legacy-project-owner", "ghost-owner-p2"]) expect(await raw("project-agents", owner)).toBeUndefined();
  expect(await raw("project-settings", "legacy-project")).toBeUndefined();
  const feed = await raw("feed");
  expect(feed.items.some((row) => row.capture_id === "legacy-capture" || row.entity_id === "legacy-owner" || row.task_id === "legacy-inbox-task")).toBe(false);
  for (const field of ["plans", "externalWorktrees", "external_worktrees", "pending"]) expect(feed[field]).toHaveLength(1);
  expect(feed.runs).toHaveLength(1);
  expect(feed.runs[0].entity_id).toBe("legacy-owner");
  const archive = await raw("archive");
  expect(archive.items.filter((row) => row.worktree_id === "legacy-archive")).toEqual([]);
  for (const row of archiveOutside) expect(archive.items).toContainEqual(row);
  const catalog = await raw("tracker-tasks", "proj-1");
  expect(catalog.tasks.map((task) => task.id)).toEqual(expect.arrayContaining(["legacy-inbox-task", "outside-task"]));
  expect(catalog.tasks.find((task) => task.id === "legacy-inbox-task").watched).toBe(false);
  expect(catalog.tasks.find((task) => task.id === "outside-task").watched).toBe(false);
  expect(await raw("tracker-task", "proj-1", "legacy-inbox-task")).toMatchObject({ task: { body: "Keep independent task body" }, timeline: [{ id: "event-1", body: "Keep timeline" }] });
  expect((await cache.readCached({ ...address("projects"), deviceId: "other-device" })).value).toEqual([{ id: "other-project", name: "Other device" }]);
}

it("a completed nonempty first snapshot reconciles legacy-only device projection membership", async () => {
  const archiveOutside = await seedLegacySnapshotMembership(), writer = create();
  expect(await publish(writer, completeSnapshotRecords(), { snapshot: true })).toBe(true);
  await expectLegacyMembershipGone({ empty: false, archiveOutside });
  expect((await raw("projects"))[0].compaction_thresholds).toEqual({ codex: 12345 });
  expect((await raw("device-projects"))[0].compaction_thresholds).toEqual({ codex: 24680 });
  expect((await raw("project-settings", "proj-1")).compaction_thresholds).toEqual({ codex: 67890 });
  expect((await raw("projects"))[1].entity_id).toBeNull();
  expect((await raw("workspaces"))[0]).toMatchObject({ work_summary: "Held runtime", lifecycle: { idle: true, holds: ["dirty"], reclaimable: false } });
  expect(await raw("project-agents", "project-owner")).toMatchObject({ pinned_agent_id: "coordinator" });
});

it("a completed empty first snapshot clears legacy-only device membership but preserves independent records", async () => {
  const archiveOutside = await seedLegacySnapshotMembership(), writer = create();
  expect(await publish(writer, [], { snapshot: true })).toBe(true);
  await expectLegacyMembershipGone({ empty: true, archiveOutside });
  expect(await raw("user-session")).toBeUndefined();
  expect(await raw("project-settings", "proj-1")).toBeUndefined();
});

const boardRuntime = () => ({
  pending: [{ entity_id: "pending-workspace", project_id: "proj-1", title: "Merging branch", state: "updating", deviceId }],
  externalWorktrees: [{ project_id: "proj-1", branch: "unadopted", worktree_id: "external-checkout", path: "/synthetic/external", deviceId }],
  external_worktrees: [{ project_id: "proj-1", branch: "unadopted", worktree_id: "external-checkout" }],
  plans: [{ task_id: "legacy-plan", project_id: "proj-1", title: "Held legacy plan" }],
  runs: [{ run_id: "runtime-run", project_id: "proj-1", goal: "Held run goal", state: "review", base_branch: "dev", base_sha: "synthetic-base-sha" }],
});

const publicationModes = ["nonempty first", "empty first", "incremental", "journal rotation"];
async function publishWithRuntimeCollections(mode) {
  const writer = create();
  if (mode === "incremental" || mode === "journal rotation") await publish(writer, deviceRecords(), { snapshot: true });
  const runtime = boardRuntime();
  await cache.writeCached(address("feed"), { ...await raw("feed"), ...runtime });
  if (mode === "journal rotation") expect(await writer.reset({ capture: await writer.capture(), expectedCursor: "cursor-1" })).toBe(true);
  const records = mode === "empty first" || mode === "journal rotation" ? [] : deviceRecords().map((record) => ({ ...record, revision: "2" }));
  expect(await publish(writer, records, {
    snapshot: mode !== "incremental", expectedCursor: mode === "incremental" ? "cursor-1" : undefined,
    response: { ...response("runtime-preserved"), incarnation: mode === "journal rotation" ? "journal-3" : "incarnation", watermark: "2" },
  })).toBe(true);
  return { feed: await raw("feed"), runtime };
}

it.each(publicationModes)("pending lifecycle observations survive a %s device publication", async (mode) => {
  const { feed, runtime } = await publishWithRuntimeCollections(mode);
  const { mergePendingRows } = await import("../src/core/inbox.js");
  const painted = mergePendingRows(feed.items, feed.pending).find((row) => row.entity_id === "pending-workspace");
  expect(painted).toMatchObject({ title: "Merging branch", pending: "updating", placeholder: true, working: true });
  expect(feed.pending).toEqual(runtime.pending);
  expect(feed.plans).toEqual(runtime.plans);
});

it.each(publicationModes)("external checkout navigation survives a %s device publication", async (mode) => {
  const { feed, runtime } = await publishWithRuntimeCollections(mode);
  const { worktreeRowIn } = await import("../src/core/feedRows.js");
  expect(worktreeRowIn(feed, "proj-1", "unadopted")).toMatchObject({ kind: "branch", run: null, worktree_id: "external-checkout", path: "/synthetic/external" });
  expect(feed.externalWorktrees).toEqual(runtime.externalWorktrees);
  expect(feed.external_worktrees).toEqual(runtime.external_worktrees);
});

it.each(publicationModes)("run body facts survive a %s device publication", async (mode) => {
  const { feed, runtime } = await publishWithRuntimeCollections(mode);
  const { runBodyIn } = await import("../src/core/feedRows.js");
  const { __cacheObserved: observed, ...body } = runBodyIn(feed, "runtime-run");
  expect(observed).toMatchObject({ at: expect.any(Number), order: expect.any(Number) });
  expect(body).toEqual(runtime.runs[0]);
  expect(runBodyIn(feed, "runtime-run")).toMatchObject({ goal: "Held run goal", state: "review", base_branch: "dev", base_sha: "synthetic-base-sha" });
});

it("plain-folder navigation uses the primary source path rather than another Git source", async () => {
  const records = deviceRecords(), source = records.find((record) => record.kind === "project_source");
  source.row.is_git = false;
  records.unshift(deviceRecord("project_source", "proj-1/other-git", { ...source.row, id: "other-git", path: "/synthetic/other-repo", mount: ".", is_git: true }));
  const writer = create();
  expect(await publish(writer, records, { snapshot: true })).toBe(true);
  const { branchStateIn } = await import("../src/views/branchSeed.js");
  expect(branchStateIn(await raw("feed"), "proj-1", "folder")).toMatchObject({ defaultTab: "files", row: { is_git: false, kind: "branch" } });
  expect((await raw("projects"))[0].is_git).toBe(false);
  expect((await raw("device-projects"))[0].is_git).toBe(false);
  expect((await raw("project-settings", "proj-1")).is_git).toBe(false);
});

it("a pending unacknowledged optimistic create fences a complete snapshot before membership cleanup", async () => {
  const archiveOutside = await seedLegacySnapshotMembership(), writer = create();
  let finish;
  mutations.wrapTaskMutationCall(deviceId, "tasks.create", () => new Promise((resolve) => { finish = resolve; }));
  const captured = await writer.capture(), before = await raw("projects");
  try {
    expect(await writer.publish({ records: [], capture: captured, snapshot: true, response: response("pending-create") })).toBe(false);
    expect(await raw("projects")).toEqual(before);
    expect((await raw("feed")).items.some((row) => row.capture_id === "legacy-capture")).toBe(true);
    expect((await raw("archive")).items).toContainEqual(archiveOutside[0]);
    expect(await writer.readCursor()).toBeUndefined();
  } finally { finish(); await Promise.resolve(); }
});

it("a completed resnapshot after journal incarnation rotation reconciles raw and legacy-only membership", async () => {
  const writer = create();
  await publish(writer, deviceRecords(), { snapshot: true, response: { ...response("journal-2"), incarnation: "journal-2" } });
  const archiveOutside = await seedLegacySnapshotMembership();
  expect(await writer.reset({ capture: await writer.capture(), expectedCursor: "journal-2" })).toBe(true);
  expect(await publish(writer, [], { snapshot: true, response: { ...response("journal-3"), incarnation: "journal-3", watermark: "9" } })).toBe(true);
  await expectLegacyMembershipGone({ empty: true, archiveOutside });
  expect((await writer.readCursor()).incarnation).toBe("journal-3");
});

it("shared project retirement fences cleanup of legacy rows even before any raw device membership exists", async () => {
  await seedLegacySnapshotMembership();
  const writer = create(), captured = await writer.capture(), before = await raw("projects");
  const authority = await import("../src/core/taskContentAuthority.js");
  await authority.mergeTaskContentRecordsTogether({ deviceId, projectId: "legacy-project" }, [], () => ({ values: [], retire: true }));
  expect(await writer.publish({ records: [], capture: captured, snapshot: true, response: response("retired-first") })).toBe(false);
  expect(await raw("projects")).toEqual(before);
});

it("thread retirement during a first snapshot fences the entire legacy membership cleanup", async () => {
  await seedLegacySnapshotMembership();
  const writer = create(), captured = await writer.capture(), before = await raw("projects");
  await cache.writeCached(address("thread", "legacy-owner", "legacy-agent"), { thread_id: "new-legacy-thread", thread_generation_revision: "2", retired_thread_ids: ["legacy-thread"], items: [] });
  expect(await writer.publish({ records: [], capture: captured, snapshot: true, response: response("retired-thread-first") })).toBe(false);
  expect(await raw("projects")).toEqual(before);
});

it.each(["coordinator", null])("an unrelated null-workspace legacy owner cannot steal a project owner proven by pin=%s or roles", async (pin) => {
  const writer = create();
  await cache.writeCached(address("project-agents", "legacy-owner"), { entity_id: "legacy-owner", pinned_agent_id: null, agents: [] });
  await publish(writer, [...deviceRecords(), ...legacyUnlinkedOwner(), ...projectOwnerRecords({ pin })], { snapshot: true });
  expect((await raw("projects"))[0].entity_id).toBe("project-owner");
  expect(await raw("project-agents", "legacy-owner")).toBeUndefined();
  expect(await raw("project-agents", "project-owner")).toMatchObject({ pinned_agent_id: pin });
  expect(await raw("row", "legacy-owner")).toBeUndefined();
});

it("an unresolved legacy null-role project keeps its held directory owner without promoting unrelated owners", async () => {
  const writer = create();
  await cache.writeCached(address("projects"), [{ id: "proj-1", project_id: "proj-1", entity_id: "project-owner" }]);
  await cache.writeCached(address("row", "legacy-owner"), { kind: "plan", entity_id: "legacy-owner", agents: [] });
  await publish(writer, [...deviceRecords(), ...legacyUnlinkedOwner(), ...projectOwnerRecords({ pin: null, roles: false })], { snapshot: true });
  expect((await raw("projects"))[0].entity_id).toBe("project-owner");
  expect(await raw("project-agents", "project-owner")).toMatchObject({ pinned_agent_id: null });
  expect(await raw("project-agents", "legacy-owner")).toBeUndefined();
  expect((await raw("row", "legacy-owner")).kind).toBe("plan");
});

it("a live owner session with no agent keeps its exact conversation anchor until its tombstone", async () => {
  const writer = create();
  const owner = projectOwnerRecords({ pin: "missing-agent" }).find((record) => record.kind === "owner_session");
  owner.row.session_started_ms = 1793534400000; owner.row.last_activity_ms = 1793534401000;
  await publish(writer, [...deviceRecords(), owner], { snapshot: true });
  expect(await raw("row", "project-owner")).toMatchObject({ entity_id: "project-owner", agents: [],
    session_started_ms: owner.row.session_started_ms, last_activity_ms: owner.row.last_activity_ms });
  expect(await raw("project-agents", "project-owner")).toMatchObject({ pinned_agent_id: "missing-agent", agents: [] });
  const { cachedFeedView } = await import("../src/core/cachedRows.js");
  const { projectAgentEntries } = await import("../src/core/inboxProjectAgent.js");
  const view = await cachedFeedView(deviceId);
  expect(projectAgentEntries(view.projects, view.items)[0].anchorMs).toBe(owner.row.session_started_ms);
  await publish(writer, [deviceRecord("owner_session", "project-owner", null, "2", { operation: "delete", member: false })],
    { expectedCursor: "cursor-1", response: response("owner-deleted") });
  expect(await raw("row", "project-owner")).toBeUndefined();
  expect((await raw("feed")).items.some((row) => row.entity_id === "project-owner")).toBe(false);
});

it("re-pinning republishes the existing identity role join and owner pin without an agent-row refresh", async () => {
  const writer = create();
  await publish(writer, [...deviceRecords(), ...projectOwnerRecords({ pin: "worker" })], { snapshot: true });
  const roleAndPinChanges = projectOwnerRecords().filter((record) => record.kind === "identity" || record.kind === "owner_session")
    .map((record) => ({ ...record, revision: "2" }));
  await publish(writer, roleAndPinChanges, { expectedCursor: "cursor-1", response: response("repinned") });
  expect(await raw("project-agents", "project-owner")).toMatchObject({ pinned_agent_id: "coordinator", agents: [
    { id: "worker", project_role: "worker" }, { id: "coordinator", project_role: "coordinator" },
  ] });
});

it("a project-owner markSeen repairs its legacy pin-only row and an older device publication cannot undo it", async () => {
  const writer = create();
  await publish(writer, [...deviceRecords(), ...projectOwnerRecords()], { snapshot: true });
  const ownerAddress = address("row", "project-owner");
  const seeded = await raw("row", "project-owner");
  const pin = seeded.agents.find((agent) => agent.id === "coordinator");
  const confirmed = { ...seeded, unread: false, unread_count: 0, needs_attention: false, unread_reason: null,
    agents: [{ ...pin, thread_generation_revision: 1, read_through_sequence: 5, unread_count: 0, unread_reason: null }] };
  const call = vi.fn(async (method) => method === "entity.seen" ? { ok: true } : { items: [confirmed] });
  vi.doMock("../src/core/inboxDevices.js", () => ({ verbCall: () => call }));
  vi.doMock("../src/core/deviceContexts.js", () => ({ contextFor: () => null, homeContext: () => ({ deviceId }) }));
  try {
    const { markSeen } = await import("../src/core/inboxSeen.js");
    expect(await markSeen("project-owner", "coordinator", 1, 5, "thread-coordinator", deviceId)).toBe(true);
    expect((await cache.readCached(ownerAddress)).value.agents).toMatchObject([{ id: "coordinator", read_through_sequence: 5, unread_count: 0 }]);
    await vi.waitFor(async () => expect((await raw("feed")).items.find((row) => row.entity_id === "project-owner").agents[0].read_through_sequence).toBe(5));
    expect(await publish(writer, projectOwnerRecords().filter((record) => record.kind === "agent").map((record) => ({ ...record, revision: "2" })),
      { expectedCursor: "cursor-1", response: response("older-project") })).toBe(true);
    expect((await raw("project-agents", "project-owner")).agents.find((agent) => agent.id === "coordinator")).toMatchObject({ read_through_sequence: 5, unread_count: 0 });
  } finally {
    vi.doUnmock("../src/core/inboxDevices.js"); vi.doUnmock("../src/core/deviceContexts.js");
  }
});

it.each(["Recent", "Today"])("device pooled session facts give the same %s ordering as the legacy directory facts", async (partition) => {
  const writer = create(), now = 1793808000000, yesterday = now - 2 * 24 * 60 * 60 * 1000;
  const records = deviceRecords(), started = partition === "Today" ? now : yesterday;
  for (const record of records.filter((record) => record.kind === "owner_session" || record.kind === "project_session")) {
    record.row.session_started_ms = started; record.row.last_activity_ms = started + 1000;
  }
  // Live pooled summaries may include an unwatched agent absent from conversations.
  const conversation = records.find((record) => record.kind === "inbox_conversation").row;
  conversation.session_started_ms = yesterday; conversation.last_activity_ms = yesterday + 1000;
  const agent = records.find((record) => record.kind === "agent").row;
  records.push(deviceRecord("agent", "unwatched-agent", { ...agent, id: "unwatched-agent", conversation_id: "unwatched-agent", watched: false, unread_count: 0, ordinal: 2 }));
  await publish(writer, records, { snapshot: true });
  const legacy = { session_started_ms: started, last_activity_ms: started + 1000 };
  const { sessionTimes } = await import("../src/core/sessionSpans.js");
  const { workspaceIsRecent } = await import("../src/core/inbox.js");
  const workspace = (await raw("workspaces"))[0], project = (await raw("projects"))[0];
  expect(sessionTimes(workspace, now)).toEqual(sessionTimes(legacy, now));
  expect(sessionTimes(project, now)).toEqual(sessionTimes(legacy, now));
  expect(workspaceIsRecent({ ...sessionTimes(workspace, now), working: false }, now))
    .toBe(workspaceIsRecent({ ...sessionTimes(legacy, now), working: false }, now));
  expect((await raw("row", "owner-1")).last_activity_ms).toBe(legacy.last_activity_ms);
});

it("directories without an owner carry the same explicit empty session as a legacy list", async () => {
  const writer = create(), prior = { session_started_ms: 1793534400000, last_activity_ms: 1793534401000 };
  await cache.writeCached(address("workspaces"), [{ id: "workspace-1", ...prior }]);
  await cache.writeCached(address("projects"), [{ id: "proj-1", project_id: "proj-1", ...prior }]);
  await publish(writer, deviceRecords().filter((record) => record.kind === "workspace" || record.kind === "project"), { snapshot: true });
  for (const kind of ["workspaces", "projects"]) expect((await raw(kind))[0])
    .toMatchObject({ session_started_ms: null, last_activity_ms: null });
});

it("workspace lifecycle durable fields merge inside the existing runtime verdict and tombstones clear only their fields", async () => {
  const writer = create();
  await cache.writeCached(address("workspaces"), [{ id: "workspace-1", lifecycle: { idle: true, holds: ["dirty"], reclaimable: false, size_bytes: 5 } }]);
  await publish(writer, deviceRecords(), { snapshot: true });
  expect((await raw("workspaces"))[0].lifecycle).toMatchObject({ idle: true, holds: ["dirty"], reclaimable: false, size_bytes: 200, pruned_bytes: 100 });
  await publish(writer, [deviceRecord("workspace_lifecycle", "workspace-1", null, "2", { operation: "delete", member: false })],
    { expectedCursor: "cursor-1", response: response("lifecycle-deleted") });
  expect((await raw("workspaces"))[0].lifecycle).toEqual({ idle: true, holds: ["dirty"], reclaimable: false });
});

it.each([false, undefined])("replaces a synced workspace size upper limit with %s", async (upperLimit) => {
  const writer = create();
  await cache.writeCached(address("workspaces"), [{ id: "workspace-1", lifecycle: { idle: true } }]);
  const records = deviceRecords();
  const first = records.find((record) => record.kind === "workspace_lifecycle");
  first.row.size_upper_limit = true;
  expect(await publish(writer, records, { snapshot: true })).toBe(true);
  const lifecycle = async () => (await raw("workspaces"))[0].lifecycle;
  expect(lifecycleView(await lifecycle()).text).toContain("up to 200 B");

  const row = { workspace_id: "workspace-1", size_bytes: 300 };
  if (upperLimit !== undefined) row.size_upper_limit = upperLimit;
  expect(await publish(writer, [deviceRecord("workspace_lifecycle", "workspace-1", row, "2")],
    { expectedCursor: "cursor-1", response: response("measured-size") })).toBe(true);
  expect((await lifecycle()).size_upper_limit).toBe(upperLimit);
  expect(lifecycleView(await lifecycle()).text).toBe("Idle · 300 B");
});

it("replaces a synced suspended workspace with a ready row and clears its suspension size", async () => {
  const writer = create();
  const records = deviceRecords();
  const ready = records.find((record) => record.kind === "workspace").row;
  const space = { before_bytes: 500, retained_bytes: 100, freed_bytes: 400, upper_limit: true };
  const snapshot = records.map((record) => record.kind === "workspace"
    ? { ...record, row: { ...ready, status: "suspended", locked: true, suspension_size: space } }
    : record);
  expect(await publish(writer, snapshot, { snapshot: true })).toBe(true);
  const [suspended] = await raw("workspaces");
  expect(workspaceStatusText(suspended)).toBe("Suspended");
  expect(suspended.suspension_size).toEqual(space);
  expect(Object.hasOwn(suspended, "suspension")).toBe(false);

  expect(await publish(writer, [deviceRecord("workspace", ready.id, ready, "2")],
    { expectedCursor: "cursor-1", response: response("resumed") })).toBe(true);
  const [restored] = await raw("workspaces");
  expect(restored.status).toBe("ready");
  expect(restored.locked).toBe(false);
  expect(Object.hasOwn(restored, "suspension_size")).toBe(false);
});

it("cold owner rows carry message title and unread reason for existing inbox consumers", async () => {
  const writer = create(); await publish(writer, deviceRecords(), { snapshot: true });
  expect(await raw("row", "owner-1")).toMatchObject({ title: "Synthetic agent", unread_reason: "reply", unread_count: 2 });
});

it("family tombstones clear lifecycle and retained session fields and remove project settings", async () => {
  const writer = create(); await publish(writer, deviceRecords(), { snapshot: true });
  const tombstone = (kind, key) => deviceRecord(kind, key, null, "2", { operation: "delete", member: false });
  await publish(writer, [tombstone("workspace_lifecycle", "workspace-1"), tombstone("owner_session", "owner-1"), tombstone("project_session", "proj-1")],
    { expectedCursor: "cursor-1", response: response("cleared") });
  const workspace = (await raw("workspaces"))[0], project = (await raw("projects"))[0];
  expect(Object.hasOwn(workspace.lifecycle || {}, "size_bytes")).toBe(false);
  expect(Object.hasOwn(workspace, "retained_last_activity_ms")).toBe(false);
  expect(Object.hasOwn(project, "retained_last_activity_ms")).toBe(false);
  expect(await raw("row", "owner-1")).toBeUndefined();
  await publish(writer, [tombstone("project", "proj-1")], { expectedCursor: "cleared", response: response("project-deleted") });
  expect(await raw("project-settings", "proj-1")).toBeUndefined();
});

it("tombstones remove rows and nested members without deleting an unwatched task entity or resurrecting membership", async () => {
  const writer = create(); await publish(writer, deviceRecords(), { snapshot: true });
  const kinds = [["workspace_directory", "workspace-1/dir-1"], ["project_source", "proj-1/source-1"], ["inbox_capture", "capture-1"], ["inbox_task", "task-1"], ["agent", "agent-1"], ["inbox_conversation", "agent-1"], ["owner_session", "owner-1"]];
  await publish(writer, kinds.map(([kind, key]) => deviceRecord(kind, key, null, "2", { operation: "delete", member: false })), { expectedCursor: "cursor-1", response: response("deleted") });
  expect((await raw("projects"))[0].sources).toEqual([]);
  expect((await raw("workspaces"))[0].directories).toEqual([]);
  expect((await raw("feed")).items).toEqual([]);
  expect(await raw("row", "owner-1")).toBeUndefined();
  expect(await raw("tracker-summary", "proj-1", "task-1")).toMatchObject({ task: { id: "task-1", watched: false } });
  await publish(writer, deviceRecords().filter((record) => kinds.some(([kind, key]) => kind === record.kind && key === record.key)), { expectedCursor: "deleted", response: response("replayed") });
  expect((await raw("feed")).items).toEqual([]);
});

it.each([false, true])("historical deletes carrying the current recreated row preserve membership across split-page=%s", async (split) => {
  const writer = create(); await publish(writer, deviceRecords(), { snapshot: true });
  const current = { ...deviceRecords().find((record) => record.kind === "inbox_capture").row, title: "Recreated capture" };
  // changes.rs overlays the historical operation on sync_device_record's
  // CURRENT row/member/revision. The row authority wins over that old verb.
  const historicalDelete = deviceRecord("inbox_capture", "capture-1", current, "5", { operation: "delete", member: true });
  const historicalUpsert = { ...historicalDelete, operation: "upsert" };
  if (split) {
    expect(await publish(writer, [historicalDelete], { expectedCursor: "cursor-1", response: response("page-1") })).toBe(true);
    expect((await raw("feed")).items.find((row) => row.capture_id === "capture-1")?.title).toBe("Recreated capture");
    expect(await publish(writer, [historicalUpsert], { expectedCursor: "page-1", response: response("page-2") })).toBe(true);
  } else {
    expect(await publish(writer, [historicalDelete, historicalUpsert], { expectedCursor: "cursor-1", response: response("page-2") })).toBe(true);
  }
  expect((await raw("feed")).items.find((row) => row.capture_id === "capture-1")?.title).toBe("Recreated capture");
});

it("retains the cache on empty incremental pages and refuses late snapshots or pending local mutations", async () => {
  const writer = create();
  await cache.writeCached(address("feed"), { items: [{ kind: "capture", capture_id: "cached", title: "Cached capture" }] });
  const held = await raw("feed");
  expect(await publish(writer, [], { snapshot: true, accept: () => false, response: response("late") })).toBe(false);
  await publish(writer, [], { response: response("empty") });
  expect(await raw("feed")).toEqual(held);
  const capture = await writer.capture(); let finish;
  mutations.wrapTaskMutationCall(deviceId, "entity.seen", () => new Promise((resolve) => { finish = resolve; }));
  expect(await writer.publish({ records: deviceRecords(), capture, expectedCursor: "empty", response: response("stale") })).toBe(false);
  expect(await raw("feed")).toEqual(held);
  finish(); await Promise.resolve();
  expect(await writer.publish({ records: deviceRecords(), capture, expectedCursor: "empty", response: response("settled-stale") })).toBe(false);
});

it("a complete resnapshot retires previously tracked records omitted after retention expiry", async () => {
  const writer = create(); await publish(writer, deviceRecords(), { snapshot: true });
  await writer.reset({ capture: await writer.capture(), expectedCursor: "cursor-1" });
  await publish(writer, deviceRecords().filter((record) => ["project", "project_source", "badge"].includes(record.kind)),
    { snapshot: true, response: { ...response("resnapshot"), watermark: "8" } });
  expect(await raw("workspaces")).toEqual([]);
  expect(await raw("row", "owner-1")).toBeUndefined();
  expect((await raw("feed")).items).toEqual([]);
  expect(await raw("tracker-summary", "proj-1", "task-1")).toMatchObject({ task: { watched: false } });
  expect(await raw("archive")).toMatchObject({ items: [] });
});

it("a retired shared task generation rejects a device capture even without a local mutation", async () => {
  const writer = create(); await publish(writer, deviceRecords(), { snapshot: true });
  const captured = await writer.capture();
  const authority = await import("../src/core/taskContentAuthority.js");
  await authority.mergeTaskContentRecordsTogether({ deviceId, projectId: "proj-1" }, [], () => ({ values: [], retire: true }));
  expect(await writer.publish({ capture: captured, records: [deviceRecord("inbox_task", "task-1", { ...deviceRecords().find((record) => record.kind === "inbox_task").row, title: "Retired title" }, "2")],
    response: response("stale"), expectedCursor: "cursor-1" })).toBe(false);
  expect((await raw("tracker-summary", "proj-1", "task-1")).task.title).toBe("Synthetic task");
});

it("a retired conversation thread rejects stale device digests without advancing the cursor", async () => {
  const writer = create(); await publish(writer, deviceRecords(), { snapshot: true });
  await cache.writeCached(address("thread", "owner-1", "agent-1"), { thread_id: "thread-2", thread_generation_revision: "2", retired_thread_ids: ["thread-1"], items: [] });
  expect(await publish(writer, deviceRecords().filter((record) => record.kind === "agent" || record.kind === "inbox_conversation").map((record) => ({ ...record, revision: "2" })),
    { expectedCursor: "cursor-1", response: response("retired") })).toBe(false);
  expect((await writer.readCursor()).cursor).toBe("cursor-1");
});

it("repairs a stale roster when a confirmed cursor has no new records", async () => {
  const writer = create();
  const records = deviceRecords();
  for (const record of records.filter(({ kind }) => ["agent", "inbox_conversation"].includes(kind))) {
    Object.assign(record.row, { thread_id: "thread-2", thread_generation_revision: "2" });
  }
  expect(await publish(writer, records, { snapshot: true })).toBe(true);
  const history = { thread_id: "thread-2", thread_generation_revision: "2", items: [], deliveredSequence: 4 };
  await cache.writeCached(address("thread", "owner-1", "agent-1"), history);
  const row = await raw("row", "owner-1");
  await cache.writeCached(address("row", "owner-1"), {
    ...row, agents: row.agents.map((agent) => ({ ...agent, thread_id: "thread-1", thread_generation_revision: "1" })),
  });

  expect(await publish(writer, [], { expectedCursor: "cursor-1", response: response("confirmed") })).toBe(true);
  expect((await raw("row", "owner-1")).agents[0].thread_id).toBe("thread-2");
  expect(await raw("thread", "owner-1", "agent-1")).toEqual(history);
});

it("scoped inbox dates clear when a project chat resumes and when its last message is removed", async () => {
  const { enrichDeviceRuntimeState } = await import("../src/core/scopedDeviceRuntime.js");
  const { inboxConversations } = await import("../src/core/inboxConversations.js");
  const owner = "project-owner", at = "2026-12-14T15:30:00Z";
  const agent = { id: "child", thread_id: "thread", state: "live", working: false, turn_open: false };
  const roster = (fields) => ({ entity_id: owner, pinned_agent_id: agent.id, agents: [{ ...agent, ...fields }] });
  await cache.writeCached(address("project-agents", owner), roster({ last_message_at: at, ended_at: at }));
  const readChat = async () => inboxConversations({ projects: [{
    deviceId, id: "project", entity_id: owner, projectKey: "synthetic-device/project",
    projectRoster: await raw("project-agents", owner),
  }] })[0];
  expect(await readChat()).toMatchObject({ done: true, doneAtMs: Date.parse(at) });
  const update = (fields) => enrichDeviceRuntimeState(deviceId, owner, roster(fields), () => true, { complete: true });
  await update({ working: true, turn_open: true, last_message_at: at });
  expect(await readChat()).toMatchObject({ working: true, done: false, doneAtMs: null, lastMessageMs: Date.parse(at) });
  await update({});
  expect(await readChat()).toMatchObject({ working: false, done: false, lastMessageMs: null });
});

it("a board read clears a legacy handoff date on the project pin without touching unlisted workers", async () => {
  const { enrichDeviceRuntimeBoard } = await import("../src/core/scopedDeviceRuntime.js");
  const owner = "project-owner", last_message_at = "2026-12-14T15:30:00Z";
  const pin = { id: "pin", thread_id: "pin-thread", working: false };
  const worker = { id: "worker", thread_id: "worker-thread", working: true, last_message_at };
  const row = { kind: "project", entity_id: owner, pinned_agent_id: pin.id, agents: [{ ...pin, last_message_at }, worker] };
  await cache.writeCached(address("row", owner), row);
  await cache.writeCached(address("project-agents", owner), row);
  await cache.writeCached(address("feed"), { items: [row] });
  await enrichDeviceRuntimeBoard(deviceId, { items: [{ ...row, agents: [pin] }] }, () => true);
  for (const held of [await raw("row", owner), await raw("project-agents", owner), (await raw("feed")).items[0]]) {
    expect(held.agents[0]).not.toHaveProperty("last_message_at");
    expect(held.agents[1]).toEqual(worker);
  }
});

it("scoped inbox dates follow the latest digest across board reads, pushes and durable catch-up", async () => {
  const writer = create();
  await publish(writer, deviceRecords(), { snapshot: true });
  const { enrichDeviceRuntimeState, enrichDeviceRuntimeBoard } = await import("../src/core/scopedDeviceRuntime.js");
  const agent = { id: "agent-1", thread_id: "thread-1", thread_generation_revision: 1 };
  const last_message_at = "2026-12-14T16:30:00Z";
  const readAgent = async () => (await raw("row", "owner-1")).agents[0];
  const push = (fields) => enrichDeviceRuntimeState(deviceId, "owner-1",
    { agents: [{ ...agent, ...fields }] }, () => true, { pushed: true });
  const capture = await writer.capture();
  const done = { last_message_at, ended_at: last_message_at };
  await enrichDeviceRuntimeBoard(deviceId, { items: [{ kind: "branch", entity_id: "owner-1",
    agents: [{ ...agent, ...done, working: false }] }] }, () => true);
  expect(await readAgent()).toMatchObject(done);
  const record = deviceRecords().find((entry) => entry.kind === "inbox_conversation");
  expect(await writer.publish({ capture, records: [{ ...record, revision: "2" }],
    expectedCursor: "cursor-1", response: response("inbox-dates") })).toBe(true);
  await push({ state: "idle" });
  await push({ thread_id: "other", working: true });
  expect(await readAgent()).toMatchObject(done);
  await push({ state: "live", working: true, last_message_at });
  expect(await readAgent()).not.toHaveProperty("ended_at");
  expect(await readAgent()).toMatchObject({ last_message_at, working: true });
  await push(done);
  const newer = "2026-12-14T16:35:00Z";
  await push({ working: false, last_message_at: newer });
  const feed = (await raw("feed")).items.find((item) => item.entity_id === "owner-1");
  expect(feed.agents[0]).toMatchObject({ last_message_at: newer });
  expect(feed.agents[0]).not.toHaveProperty("ended_at");
});

it("runtime state enrichment during a capture does not cancel durable catch-up or lose its newer working fields", async () => {
  const writer = create(); await publish(writer, deviceRecords(), { snapshot: true });
  const captured = await writer.capture();
  const { enrichDeviceRuntimeState } = await import("../src/core/scopedDeviceRuntime.js");
  const agent = { id: "agent-1", thread_id: "thread-1", thread_generation_revision: 1, working: true, state: "live" };
  await enrichDeviceRuntimeState(deviceId, "owner-1", { working: true, agents_running: 1,
    agents: [{ ...agent, turn_open: false }] }, () => true);
  const conversation = deviceRecords().find((record) => record.kind === "inbox_conversation");
  expect(await writer.publish({ capture: captured, records: [{ ...conversation, revision: "2", row: { ...conversation.row, title: "New durable title" } }],
    expectedCursor: "cursor-1", response: response("runtime-state") })).toBe(true);
  expect(await raw("row", "owner-1")).toMatchObject({ title: "New durable title", working: true, agents_running: 1,
    agents: [{ working: true, turn_open: false, state: "live" }] });
  await enrichDeviceRuntimeState(deviceId, "owner-1", { agents: [agent] }, () => true);
  expect((await raw("row", "owner-1")).agents[0]).not.toHaveProperty("turn_open");
});

const rejectedPiModel = "mock/org/exact:model";
const livePiAgent = { id: "agent-1", thread_id: "thread-1", thread_generation_revision: 1,
  state: "live", surface_session_generation: "original" };

it("caches the exact Pi refusal and keeps it through partial and durable updates", async () => {
  const writer = create(); await publish(writer, deviceRecords(), { snapshot: true });
  const captured = await writer.capture();
  const { enrichDeviceRuntimeState } = await import("../src/core/scopedDeviceRuntime.js");
  const owner = "owner-1";
  const update = (agent) => enrichDeviceRuntimeState(deviceId, owner, { agents: [agent] }, () => true);
  await update({ ...livePiAgent, rejected_model: rejectedPiModel });
  expect((await raw("row", owner)).agents[0]).toMatchObject({ rejected_model: rejectedPiModel });
  const conversation = deviceRecords().find((record) => record.kind === "inbox_conversation");
  expect(await writer.publish({ capture: captured, records: [{ ...conversation, revision: "2" }],
    expectedCursor: "cursor-1", response: response("model-refusal") })).toBe(true);
  await update(livePiAgent);
  expect((await raw("row", owner)).agents[0]).toMatchObject({ rejected_model: rejectedPiModel });
  expect((await raw("feed")).items.find(({ entity_id }) => entity_id === owner).agents[0])
    .toMatchObject({ rejected_model: rejectedPiModel });
});

it.each([
  ["a complete digest omits it", livePiAgent, true],
  ["the session stops", { ...livePiAgent, state: "idle" }, false],
  ["another session replaces it", { ...livePiAgent, surface_session_generation: "replacement" }, false],
  ["a complete roster omits the agent", null, true],
])("clears a cached Pi refusal when %s", async (_case, incoming, complete) => {
  const { enrichDeviceRuntimeState } = await import("../src/core/scopedDeviceRuntime.js");
  const owner = "owner-1";
  const row = { entity_id: owner, agents: [{ ...livePiAgent, rejected_model: rejectedPiModel }] };
  await cache.writeCached(address("row", owner), row);
  await cache.writeCached(address("feed"), { items: [row] });
  await enrichDeviceRuntimeState(deviceId, owner, { agents: incoming ? [incoming] : [] }, () => true, { complete });
  expect((await raw("row", owner)).agents[0]).not.toHaveProperty("rejected_model");
  expect((await raw("feed")).items[0].agents[0]).not.toHaveProperty("rejected_model");
});

it.each(["idle", "absent"])("a reconnect board pull clears the maker's clock when its cached worker is %s", async (state) => {
  const writer = create();
  const records = deviceRecords().map((record) => record.kind === "agent"
    ? { ...record, row: { ...record.row, created_by: "maker" } } : record);
  await publish(writer, records, { snapshot: true });
  const { enrichDeviceRuntimeState, enrichDeviceRuntimeBoard } = await import("../src/core/scopedDeviceRuntime.js");
  const { agentLineage, withRollup } = await import("../src/core/agentLineageModel.js");
  const { railWorkStatus } = await import("../src/core/agentRailModel.js");
  const worker = { id: "agent-1", thread_id: "thread-1", thread_generation_revision: 1 };
  const working_time = { since: "2026-11-08T16:41:11Z" };
  const maker = { id: "maker", state: "idle" };
  const clock = async () => {
    const agent = (await raw("row", "owner-1")).agents[0];
    const lineage = agentLineage([{ agent: maker, entityId: "project-owner" }, { agent, entityId: "owner-1" }], { namesMakers: true });
    return railWorkStatus(null, Date.parse("2026-12-12T17:41:11Z"), [], "Agent", withRollup(maker, lineage)).working;
  };
  await enrichDeviceRuntimeState(deviceId, "owner-1", {
    agents: [{ ...worker, state: "live", working: true, working_time }],
  }, () => true);
  expect(await clock()).toBe("817:00");

  const agents = state === "absent" ? [] : [{ ...worker, state, working: false, working_time: null }];
  await enrichDeviceRuntimeBoard(deviceId, { items: [{ kind: "branch", entity_id: "owner-1", agents }] }, () => true);

  expect((await raw("row", "owner-1")).agents[0]).toMatchObject({ working: false, working_time: null });
  expect(await clock()).toBe("");
});

it("a stopped worker's state push supersedes a pending board clock observation", async () => {
  const writer = create();
  await publish(writer, deviceRecords(), { snapshot: true });
  const { enrichDeviceRuntimeState, enrichDeviceRuntimeBoard } = await import("../src/core/scopedDeviceRuntime.js");
  const { pushFence } = await import("../src/core/pushFence.js");
  const worker = { id: "agent-1", thread_id: "thread-1", thread_generation_revision: 1 };
  const fence = pushFence();
  await enrichDeviceRuntimeState(deviceId, "owner-1", {
    agents: [{ ...worker, state: "idle", working: false, working_time: null }],
  }, () => true, { pushed: true });
  await enrichDeviceRuntimeBoard(deviceId, { items: [{
    kind: "branch", entity_id: "owner-1",
    agents: [{ ...worker, state: "live", working: true, working_time: { since: "2026-11-08T16:41:11Z" } }],
  }] }, () => true, { fence });
  expect((await raw("row", "owner-1")).agents[0]).toMatchObject({ state: "idle", working: false, working_time: null });
});

it("runtime workspace verdict enrichment during a capture survives a durable workspace update", async () => {
  const writer = create(); await publish(writer, deviceRecords(), { snapshot: true });
  const captured = await writer.capture();
  const { enrichDeviceRuntimeBoard } = await import("../src/core/scopedDeviceRuntime.js");
  await enrichDeviceRuntimeBoard(deviceId, { workspaces: [{ id: "workspace-1", work_summary: "Working", can_finish: false,
    finish_blockers: ["Working"], lifecycle: { idle: true, holds: ["agent_working"], reclaimable: false, size_bytes: 9999 } }] }, () => true);
  const workspace = deviceRecords().find((record) => record.kind === "workspace");
  expect(await writer.publish({ capture: captured, records: [{ ...workspace, revision: "2", row: { ...workspace.row, locked: true } }],
    expectedCursor: "cursor-1", response: response("runtime-workspace") })).toBe(true);
  expect((await raw("workspaces"))[0]).toMatchObject({ locked: true, work_summary: "Working", finish_blockers: ["Working"],
    lifecycle: { idle: true, holds: ["agent_working"], size_bytes: 200 } });
});

it("a clock-only session observation during a capture survives durable session catch-up", async () => {
  const writer = create(); await publish(writer, deviceRecords(), { snapshot: true });
  const captured = await writer.capture(), session = await raw("user-session");
  const { writeListedUserSession } = await import("../src/core/userSessionCache.js");
  await writeListedUserSession(deviceId, { user_session: { ...session, gap_ms: 21600000, now_ms: 1793534500000 } }, () => true, () => true);
  await cache.mergeCachedAtomically(address("user-session"), (held) => ({ ...held, gap_ms: 21600000 }));
  const record = deviceRecords().find((record) => record.kind === "user_session");
  expect(await writer.publish({ capture: captured, records: [{ ...record, revision: "2", row: { ...record.row, last_activity_ms: 1793534401000 } }],
    expectedCursor: "cursor-1", response: response("runtime-clock") })).toBe(true);
  expect(await raw("user-session")).toMatchObject({ last_activity_ms: 1793534401000, now_ms: 1793534500000, gap_ms: 21600000 });
});

it("runtime-only admission never permits an owned read mark change or a push fence", async () => {
  const writer = create(); await publish(writer, deviceRecords(), { snapshot: true });
  const captured = await writer.capture(), row = await raw("row", "owner-1");
  await cache.writeCached(address("row", "owner-1"), { ...row, working: true, unread_count: 0,
    agents: row.agents.map((agent) => ({ ...agent, read_through_sequence: 5, unread_count: 0 })) });
  const project = deviceRecords().find((record) => record.kind === "project");
  expect(await writer.publish({ capture: captured, records: [{ ...project, revision: "2" }], expectedCursor: "cursor-1", response: response("owned-changed") })).toBe(false);
  const nextCapture = await writer.capture();
  const { notePush } = await import("../src/core/pushFence.js");
  notePush(address("row", "owner-1"));
  expect(await writer.publish({ capture: nextCapture, records: [{ ...project, revision: "2" }], expectedCursor: "cursor-1", response: response("push-fenced") })).toBe(false);
});

it("metadata-only publications advance without republishing raw retired owner generations", async () => {
  const writer = create(); await publish(writer, deviceRecords(), { snapshot: true });
  const captured = await writer.capture(), row = await cache.readCanonicalCached(address("row", "owner-1"));
  await cache.writeCached(address("thread", "owner-1", "agent-1"), { thread_id: "thread-2", thread_generation_revision: "2", retired_thread_ids: ["thread-1"], items: [] });
  const project = deviceRecords().find((record) => record.kind === "project");
  expect(await writer.publish({ capture: captured, records: [{ ...project, revision: "2", row: { ...project.row, name: "Late metadata" } }],
    expectedCursor: "cursor-1", response: response("retired-metadata") })).toBe(true);
  expect((await writer.readCursor()).cursor).toBe("retired-metadata");
  expect((await raw("projects"))[0].name).toBe("Late metadata");
  expect((await cache.readCanonicalCached(address("row", "owner-1"))).write).toBe(row.write);
});

it.each([false, true])("a split agent/conversation generation change advances while holding its complete cached projection with local reset=%s", async (localReset) => {
  const writer = create(); await publish(writer, deviceRecords(), { snapshot: true });
  const agent = deviceRecords().find((record) => record.kind === "agent");
  await cache.writeCached(address("thread", "owner-1", "agent-1"), { thread_id: "thread-2", thread_generation_revision: "2", retired_thread_ids: ["thread-1"], items: [] });
  if (localReset) await cache.mergeCachedAtomically(address("row", "owner-1"), (held) => ({ ...held, last_message_summary: null,
    agents: held.agents.map((agent) => ({ ...agent, thread_id: "thread-2", thread_generation_revision: "2", read_through_sequence: 0, unread_count: 0 })) }));
  const project = deviceRecords().find((record) => record.kind === "project");
  expect(await publish(writer, [{ ...project, revision: "2" }], { expectedCursor: "cursor-1",
    response: { ...response("metadata-prefix"), continuation: "next-agent" } })).toBe(true);
  expect((await raw("row", "owner-1")).agents[0].thread_id).toBe(localReset ? "thread-2" : "thread-1");
  expect(await publish(writer, [{ ...agent, revision: "2", row: { ...agent.row, thread_id: "thread-2", thread_generation_revision: "2" } }],
    { expectedCursor: "metadata-prefix", response: { ...response("new-agent"), continuation: "next-conversation" } })).toBe(true);
  expect((await raw("row", "owner-1")).agents[0].thread_id).toBe(localReset ? "thread-2" : "thread-1");
  expect((await raw("row", "owner-1")).last_message_summary).toBe(localReset ? null : "Synthetic reply");
  const conversation = deviceRecords().find((record) => record.kind === "inbox_conversation");
  expect(await publish(writer, [{ ...conversation, revision: "2", row: { ...conversation.row, thread_id: "thread-2", thread_generation_revision: "2", title: "New generation", last_message_summary: null } }],
    { expectedCursor: "new-agent", response: response("new-conversation") })).toBe(true);
  expect((await raw("row", "owner-1")).title).toBe("New generation");
  expect((await raw("row", "owner-1")).last_message_summary).toBeNull();
});

it("a new-generation local read mark wins over a still older complete roster generation", async () => {
  const writer = create(); await publish(writer, [...deviceRecords(), ...projectOwnerRecords()], { snapshot: true });
  await cache.writeCached(address("thread", "project-owner", "coordinator"), { thread_id: "thread-coordinator-2", thread_generation_revision: "2", retired_thread_ids: ["thread-coordinator"], items: [] });
  await cache.mergeCachedAtomically(address("row", "project-owner"), (held) => ({ ...held, last_message_summary: null,
    agents: held.agents.map((agent) => ({ ...agent, thread_id: "thread-coordinator-2", thread_generation_revision: "2", read_through_sequence: 5, unread_count: 0 })) }));
  const agent = projectOwnerRecords().find((record) => record.key === "coordinator" && record.kind === "agent");
  expect(await publish(writer, [{ ...agent, revision: "2", row: { ...agent.row, thread_id: "thread-coordinator-2", thread_generation_revision: "2" } }],
    { expectedCursor: "cursor-1", response: response("new-generation-read") })).toBe(true);
  expect((await raw("row", "project-owner")).agents[0]).toMatchObject({ thread_id: "thread-coordinator-2", read_through_sequence: 5, unread_count: 0 });
});

it("an unwatch tombstone resolves a split generation without attaching old conversation fields to the new agent", async () => {
  const writer = create(); await publish(writer, deviceRecords(), { snapshot: true });
  await cache.writeCached(address("thread", "owner-1", "agent-1"), { thread_id: "thread-2", thread_generation_revision: "2", retired_thread_ids: ["thread-1"], items: [] });
  const agent = deviceRecords().find((record) => record.kind === "agent");
  const next = { ...agent, revision: "2", row: { ...agent.row, thread_id: "thread-2", thread_generation_revision: "2", watched: false,
    read_through_sequence: "0", unread_count: 0, unread_reason: null, title: null, topic: null, name: null } };
  expect(await publish(writer, [next], { expectedCursor: "cursor-1", response: { ...response("unwatch-agent"), continuation: "unwatch-conversation" } })).toBe(true);
  expect((await raw("row", "owner-1")).agents[0].thread_id).toBe("thread-1");
  expect(await publish(writer, [deviceRecord("inbox_conversation", "agent-1", null, "2", { operation: "delete", member: false })],
    { expectedCursor: "unwatch-agent", response: response("unwatched") })).toBe(true);
  const row = await raw("row", "owner-1");
  expect(row.agents[0]).toMatchObject({ thread_id: "thread-2", read_through_sequence: "0", unread_count: 0, title: null });
  expect(row.agents[0].last_message_summary).toBeUndefined();
  expect(row.last_message_summary).toBeNull();
  expect(row.title).not.toBe("Synthetic agent");
});

it("an explicit empty conversation preview clears its same-generation previous summary", async () => {
  const writer = create(); await publish(writer, deviceRecords(), { snapshot: true });
  const conversation = deviceRecords().find((record) => record.kind === "inbox_conversation");
  expect(await publish(writer, [{ ...conversation, revision: "2", row: { ...conversation.row, last_message_summary: null } }],
    { expectedCursor: "cursor-1", response: response("empty-preview") })).toBe(true);
  expect((await raw("row", "owner-1")).last_message_summary).toBeNull();
});

it("refuses a stale capture when a previously absent owner row was created during its request", async () => {
  const writer = create(), capture = await writer.capture();
  await cache.writeCached(address("row", "owner-1"), { entity_id: "owner-1", title: "Immediate local row", agents: [] });
  expect(await writer.publish({ capture, records: deviceRecords(), response: response(), snapshot: true })).toBe(false);
  expect(await raw("row", "owner-1")).toMatchObject({ title: "Immediate local row" });
  expect(await writer.readCursor()).toBeUndefined();
});

it.each(["project-settings", "tracker-summary-identity", "tracker-summary"])("a newer %s write made during the request fences a device publication", async (kind) => {
  const writer = create(); await publish(writer, deviceRecords(), { snapshot: true });
  const captured = await writer.capture();
  const sub = kind === "tracker-summary-identity" ? "agent-1" : kind === "tracker-summary" ? "task-1" : "";
  const target = address(kind, "proj-1", sub), value = { title: "Newer immediate value" };
  await cache.writeCached(target, value);
  expect(await writer.publish({ capture: captured, records: deviceRecords().map((record) => ({ ...record, revision: "2" })),
    expectedCursor: "cursor-1", response: response("stale-write") })).toBe(false);
  expect((await cache.readCached(target)).value).toEqual(value);
  expect((await writer.readCursor()).cursor).toBe("cursor-1");
});

it("a newer read mark in the complete project roster wins over an older owner row", async () => {
  const writer = create(); await publish(writer, [...deviceRecords(), ...projectOwnerRecords()], { snapshot: true });
  const roster = await raw("project-agents", "project-owner");
  await cache.writeCached(address("project-agents", "project-owner"), { ...roster, agents: roster.agents.map((agent) => agent.id === "coordinator"
    ? { ...agent, read_through_sequence: 5, unread_count: 0, unread_reason: null } : agent) });
  expect(await publish(writer, projectOwnerRecords().filter((record) => record.kind === "agent").map((record) => ({ ...record, revision: "2" })),
    { expectedCursor: "cursor-1", response: response("older-owner") })).toBe(true);
  expect((await raw("project-agents", "project-owner")).agents.find((agent) => agent.id === "coordinator")).toMatchObject({ read_through_sequence: 5, unread_count: 0 });
});

it("keeps a local mark-read and unread badges across older conversation publication until bridge confirmation", async () => {
  const writer = create(); await publish(writer, deviceRecords(), { snapshot: true });
  const before = await cache.readCached(address("row", "owner-1"));
  await cache.mergeCachedReadState(address("row", "owner-1"), before, (row) => ({ ...row, unread: false, unread_count: 0, agents: row.agents.map((agent) => ({ ...agent, thread_generation_revision: 1, read_through_sequence: 5, unread_count: 0, unread_reason: null })) }));
  const older = deviceRecords().find((record) => record.kind === "inbox_conversation");
  await publish(writer, [{ ...older, revision: "2" }], { expectedCursor: "cursor-1", response: response("old-state") });
  expect(await raw("row", "owner-1")).toMatchObject({ unread_count: 0, agents: [{ read_through_sequence: 5, unread_count: 0 }] });
  expect((await raw("feed")).items.find((row) => row.entity_id === "owner-1")).toMatchObject({ unread_count: 0 });
  await publish(writer, [{ ...older, revision: "3", row: { ...older.row, read_through_sequence: "5", unread_count: 0, unread_reason: null } }], { expectedCursor: "old-state", response: response("confirmed") });
  expect(await raw("row", "owner-1")).toMatchObject({ agents: [{ read_through_sequence: "5", unread_count: 0 }] });
});

it("cursor persistence failure rolls the whole device publication back", async () => {
  const writer = create();
  const put = IDBObjectStore.prototype.put;
  const refusal = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function(value, key) {
    if (String(key).includes("sync-cursor")) throw new DOMException("full", "QuotaExceededError");
    return put.call(this, value, key);
  });
  try { expect(await publish(writer, deviceRecords(), { snapshot: true })).toBe(false); }
  finally { refusal.mockRestore(); }
  expect(await raw("projects")).toBeUndefined(); expect(await writer.readCursor()).toBeUndefined();
});

it("accepts a committed reset with an already absent cursor after a lease expires", async () => {
  const writer = create();
  const capture = await writer.capture();
  expect(await writer.reset({ capture, expectedCursor: null, accept: () => false })).toBe(false);
  expect(await writer.reset({ capture, expectedCursor: "other-tab" })).toBe(false);
  expect(await writer.reset({ capture, expectedCursor: null })).toBe(true);
  expect(await writer.readCursor()).toBeUndefined();
});

it("publishes the Inbox once while an unrelated unwatched task opens, preserving its fresh detail", async () => {
  const writer = create();
  const places = ["tracker-summary", "tracker-task"].map((kind) => address(kind, "proj-1", "task-2"));
  const task = { id: "task-2", project_id: "proj-1", watched: false, title: "cached" };
  for (const place of places) await cache.writeCached(place, { task });
  const capture = await writer.capture();
  for (const place of places) await cache.writeCached(place, { task: { ...task, title: "opening" }, read_order: 12 });
  expect(await writer.publish({ snapshot: true, records: deviceRecords(), capture, response: response() })).toBe(true);
  expect(await writer.readCursor()).toMatchObject({ cursor: "cursor-1" });
  expect(await raw("tracker-summary", "proj-1", "task-1")).toMatchObject({ task: { watched: true } });
  for (const place of places) expect((await cache.readCached(place)).value).toMatchObject({ task: { title: "opening" }, read_order: 12 });
});

it.each(["incoming", "was watched", "now watched", "push", "unknown"])(
  "still rejects a snapshot after a concurrent task write with %s membership or authority", async (reason) => {
    const writer = create(), id = reason === "incoming" ? "task-1" : "task-2";
    const place = address("tracker-task", "proj-1", id);
    const task = { id, project_id: "proj-1", watched: reason === "was watched" };
    await cache.writeCached(place, { task });
    const capture = await writer.capture();
    await cache.writeCached(place, { task: { ...task, title: "new", watched: reason === "unknown" ? undefined : reason === "now watched" } });
    if (reason === "push") (await import("../src/core/pushFence.js")).notePush(place);
    expect(await writer.publish({ snapshot: true, records: deviceRecords(), capture, response: response() })).toBe(false);
    expect(await writer.readCursor()).toBeUndefined();
    expect(await raw("tracker-task", "proj-1", id)).toMatchObject({ task: { title: "new" } });
  });

it("fences a previous Inbox member omitted from the next snapshot even when the detail already says unwatched", async () => {
  const writer = create(), records = deviceRecords();
  expect(await publish(writer, records, { snapshot: true })).toBe(true);
  const task = { id: "task-1", project_id: "proj-1", watched: false };
  for (const kind of ["tracker-summary", "tracker-task"]) await cache.writeCached(address(kind, "proj-1", task.id), { task });
  await cache.writeCached(address("tracker-tasks", "proj-1"), { tasks: [task] });
  const capture = await writer.capture();
  await cache.writeCached(address("tracker-task", "proj-1", task.id), { task: { ...task, title: "new" } });
  expect(await writer.publish({ snapshot: true, records: records.filter((row) => row.kind !== "inbox_task"),
    expectedCursor: "cursor-1", capture, response: response("after") })).toBe(false);
  expect((await writer.readCursor()).cursor).toBe("cursor-1");
});

it("keeps the snapshot when opening a cached detail creates its first unwatched summary", async () => {
  const writer = create(), tracker = await import("../src/core/trackerCache.js");
  const task = { id: "task-2", project_id: "proj-1", title: "Opening", watched: false };
  await tracker.writeTaskRecord(deviceId, task.project_id, task.id, { task, timeline: [] });
  const capture = await writer.capture();
  await cache.writeCached(address("tracker-summary", task.project_id, task.id), { task });
  expect(await writer.publish({ snapshot: true, records: deviceRecords(), capture, response: response() })).toBe(true);
  expect(await raw("tracker-summary", task.project_id, task.id)).toMatchObject({ task });
});

it("does not assume nonmembership for a new summary with no captured task", async () => {
  const writer = create(), capture = await writer.capture();
  const task = { id: "task-2", project_id: "proj-1", title: "New", watched: false };
  await cache.writeCached(address("tracker-summary", task.project_id, task.id), { task });
  expect(await writer.publish({ snapshot: true, records: deviceRecords(), capture, response: response() })).toBe(false);
  expect(await writer.readCursor()).toBeUndefined();
});
