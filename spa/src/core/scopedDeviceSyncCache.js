// Device publication and its opaque recovery position commit together. Raw
// family rows exist only to join independent deltas into established caches.
import { cachedAddresses, DELETE_CACHED_RECORD, mergeCachedRecordsTogether, readCanonicalCached,
  readCanonicalCachedMany, recordWriteOf } from "./localCache.js";
import { captureTaskContentRead, taskContentFragment } from "./taskContentAuthority.js";
import { taskMutationEpoch, taskMutationsPending } from "./taskMutationFence.js";
import { syncCursorAddress } from "./scopedTaskSyncCache.js";
import { taskRecordValue } from "./scopedTaskSyncRecords.js";
import { summaryAddress } from "./taskSummaryCache.js";
import { summaryPatch } from "./taskSummaryProjection.js";
import { taskAddress, tasksAddress } from "./trackerCache.js";
import { pushFence, pushedSince } from "./pushFence.js";
import { deviceOwnedProjection } from "./scopedDeviceFields.js";
import { advanceCachedThread, advancesCachedThread } from "./conversationReset.js";
import { deviceArchive, deviceConversationRecords, deviceDirectories, deviceFamilies, deviceFeed, deviceListedOwners, deviceOwners,
  devicePendingConversationOwners, deviceProjectRosters, deviceRecordAddress,
  deviceProjectReplica, deviceRecordId, deviceRoot, removedDeviceRecord } from "./scopedDeviceSyncRecords.js";

const addressKey = ({ deviceId, entityId, kind, sub = "" }) => JSON.stringify([deviceId, entityId, kind, sub]);
const distinct = (addresses) => [...new Map(addresses.map((address) => [addressKey(address), address])).values()];
const taskKinds = new Set(["tracker-summary", "tracker-task", "tracker-tasks"]);
const dataKinds = new Set(["sync-device-record", "projects", "workspaces", "device-projects", "project-settings", "row", "project-agents",
  "feed", "archive", "user-session", "tracker-summary-identity", ...taskKinds]);
const sourceRow = (record) => record.row || record.previousRow;
const taskPlace = (deviceId, record) => ({ deviceId, projectId: sourceRow(record)?.project_id });
const rawRows = (addresses, held) => new Map(addresses.flatMap((address, index) => address.kind === "sync-device-record" && held[index]?.value
  ? [[address.sub, held[index].value]] : []));
const isCurrentRevision = (previous, record, incarnation) => previous?.incarnation !== incarnation
  || BigInt(record.revision) > BigInt(previous.revision)
  || !previous.deleted && BigInt(record.revision) === BigInt(previous.revision);

function stageRecords(rows, records, incarnation) {
  const admitted = [];
  for (const record of records) {
    if (!deviceFamilies.has(record.kind)) continue;
    const key = deviceRecordId(record.kind, record.key), previous = rows.get(key);
    if (!isCurrentRevision(previous, record, incarnation)) continue;
    if (record.operation === "invalidate") continue;
    const deleted = removedDeviceRecord(record);
    const next = { ...record, incarnation, deleted, ...(deleted ? { previousRow: sourceRow(previous || record) } : {}) };
    rows.set(key, next); admitted.push(next);
  }
  return admitted;
}

function snapshotDeletions(rows, records, response, snapshot) {
  if (!snapshot) return [];
  const present = new Set(records.map((record) => deviceRecordId(record.kind, record.key)));
  return [...rows.values()].filter((record) => !record.deleted && !present.has(deviceRecordId(record.kind, record.key))
    && (record.incarnation !== response.incarnation || BigInt(record.revision) <= BigInt(response.watermark)))
    .map((record) => ({ kind: record.kind, key: record.key, revision: response.watermark,
      operation: "delete", member: false, row: null }));
}

const knownProjects = (records) => [...new Set(records.map((record) => sourceRow(record)?.project_id).filter(Boolean))];

function capturedProjects(addresses, held, rows) {
  const projects = new Set(knownProjects(rows));
  for (const [index, address] of addresses.entries()) {
    if (taskKinds.has(address.kind) || ["project-settings", "tracker-summary-identity"].includes(address.kind)) projects.add(address.entityId);
    for (const row of cachedProjectRows(address.kind, held[index]?.value)) {
      const id = ["projects", "device-projects"].includes(address.kind) ? row.id || row.project_id : row.project_id;
      if (id) projects.add(id);
    }
  }
  return [...projects].filter(Boolean);
}

function cachedProjectRows(kind, value) {
  if (["projects", "device-projects", "workspaces"].includes(kind)) return Array.isArray(value) ? value : [];
  return value ? [value] : [];
}

function capturedWatchTasks(addresses, held) {
  const tasks = new Map();
  for (const [index, address] of addresses.entries()) {
    if (!taskKinds.has(address.kind)) continue;
    for (const task of watchTaskRows(address, held[index])) if (task?.id && task.watched === true) {
      const row = { ...summaryPatch(undefined, task), project_id: address.entityId };
      tasks.set(JSON.stringify([address.entityId, task.id]), row);
    }
  }
  return [...tasks.values()];
}

const watchTaskRows = (address, record) => address.kind === "tracker-tasks" ? record?.value?.tasks || [] : [record?.value?.task];

function legacyWatchDeletions(tasks, records, response, snapshot) {
  if (!snapshot) return [];
  const present = new Set(records.filter((record) => record.kind === "inbox_task" && !removedDeviceRecord(record)).map((record) => record.key));
  // Device absence retires watch membership only; catalog/detail content is
  // owned independently and is never deleted by this synthetic tombstone.
  return tasks.filter((task) => !present.has(task.id)).map((task) => ({ kind: "inbox_task", key: task.id,
    revision: response.watermark, operation: "delete", member: false, row: null, previousRow: task }));
}

function captureThreadAddresses(deviceId, addresses, held) {
  const threads = [];
  for (const [index, address] of addresses.entries()) {
    const value = held[index]?.value;
    const agents = cachedThreadAgents(address, value);
    for (const agent of agents) if (agent?.id) threads.push(deviceRoot(deviceId, "thread",
      agent.owner_id || address.entityId, agent.conversation_id || agent.id));
  }
  return distinct(threads);
}

function cachedThreadAgents(address, value) {
  if (["row", "project-agents"].includes(address.kind)) return value?.agents || [];
  if (address.kind === "sync-device-record" && value?.kind === "agent" && !value.deleted) return [value.row];
  return [];
}

const threadIdentity = (record) => record?.value ? JSON.stringify([record.value.thread_id,
  String(record.value.thread_generation_revision ?? ""), record.value.retired_thread_ids || []]) : null;

function snapshotThreadsCurrent(captured, writer) {
  return [...captured.threads.values()].every(({ address, identity }) => threadIdentity(writer.get(address)) === identity);
}

function targetAddresses(deviceId, records, previous, existing, snapshot) {
  const rows = [...previous, ...records];
  const roots = ["projects", "workspaces", "device-projects", "feed", "archive", "user-session"].map((kind) => deviceRoot(deviceId, kind));
  const owners = rows.map(sourceRow).map((row) => row?.owner_id).filter(Boolean);
  const projects = knownProjects(rows);
  const taskProjects = knownProjects(rows.filter((record) => record.kind === "inbox_task"));
  return distinct([...roots, ...existing.filter((address) => dataKinds.has(address.kind) && (snapshot || !taskKinds.has(address.kind))),
    ...rows.map((record) => deviceRecordAddress(deviceId, record.kind, record.key)),
    ...owners.flatMap((owner) => [deviceRoot(deviceId, "row", owner), deviceRoot(deviceId, "project-agents", owner)]),
    ...rows.filter((record) => record.kind === "agent" && sourceRow(record)).map((record) => {
      const agent = sourceRow(record);
      return deviceRoot(deviceId, "thread", agent.owner_id, agent.conversation_id || agent.id);
    }),
    ...projects.map((project) => deviceRoot(deviceId, "project-settings", project)),
    ...taskProjects.map((project) => tasksAddress(deviceId, project)),
    ...rows.filter((record) => record.kind === "inbox_task" && sourceRow(record)?.project_id).flatMap((record) => {
      const place = taskPlace(deviceId, record);
      return [summaryAddress(place, record.key), taskAddress(deviceId, place.projectId, record.key)];
    }),
    ...projects.flatMap((project) => rows.filter((record) => record.kind === "identity").map((record) =>
      deviceRoot(deviceId, "tracker-summary-identity", project, record.key))),
  ]);
}

function projectionWriter(addresses, held) {
  const heldByKey = new Map(addresses.map((address, index) => [addressKey(address), held[index]])), next = new Map();
  const get = (address) => heldByKey.get(addressKey(address));
  return { addresses, get, next, set: (address, value) => next.set(addressKey(address), value),
    values: () => addresses.map((address) => next.get(addressKey(address)) ?? null) };
}

function writeDirectories(rows, writer, deviceId, snapshot) {
  const held = (kind, owner = "") => writer.get(deviceRoot(deviceId, kind, owner))?.value;
  const directories = deviceDirectories(rows, held, deviceId, snapshot);
  for (const kind of ["projects", "workspaces"]) writer.set(deviceRoot(deviceId, kind), directories[kind]);
  const deviceProjects = new Map((held("device-projects") || []).map((project) => [project.id || project.project_id, project]));
  writer.set(deviceRoot(deviceId, "device-projects"), directories.projects.map((project) => deviceProjectReplica(rows, project, deviceProjects.get(project.id))));
  for (const project of directories.projects) writer.set(deviceRoot(deviceId, "project-settings", project.id),
    deviceProjectReplica(rows, project, held("project-settings", project.id)));
  for (const record of [...rows.values()].filter((record) => record.kind === "project" && record.deleted)) {
    writer.set(deviceRoot(deviceId, "project-settings", record.key), DELETE_CACHED_RECORD);
  }
  const fullOwners = deviceOwners(rows, held, deviceId);
  const rosters = deviceProjectRosters(rows, fullOwners, held);
  const owners = deviceListedOwners(fullOwners, rosters);
  const visible = writeOwners(rows, owners, rosters, held, writer, deviceId);
  removeUnclassifiedOwners(rows, fullOwners, rosters, writer, deviceId);
  removeDeletedOwners(rows, owners, rosters, writer, deviceId);
  writer.set(deviceRoot(deviceId, "feed"), deviceFeed(rows, visible, directories, held, deviceId, snapshot));
  if (snapshot) retireSnapshotMembers(writer, deviceId, directories, fullOwners, rosters);
}

function retireSnapshotMembers(writer, deviceId, directories, owners, rosters) {
  const members = { "project-settings": new Set(directories.projects.map((project) => project.id)),
    row: new Set(owners.keys()), "project-agents": new Set(rosters.keys()) };
  for (const address of writer.addresses) {
    if (address.deviceId === deviceId && members[address.kind] && !members[address.kind].has(address.entityId)) {
      writer.set(address, DELETE_CACHED_RECORD);
    }
  }
  // Summary identity replicas also serve independent task query/history
  // memberships; absence from the device directory cannot evict those names.
}

function ownerDigests(rows) {
  const agents = [...rows.values()].filter((record) => record.kind === "agent" && !record.deleted);
  const groups = new Map();
  for (const record of [...agents, ...deviceConversationRecords(rows)]) {
    const owner = record.row.owner_id;
    if (!groups.has(owner)) groups.set(owner, []);
    groups.get(owner).push(record);
  }
  return groups;
}

const cachedFeedOwner = (held, owner) => held("row", owner)
  || held("feed")?.items?.find((row) => (row.entity_id || row.run_id) === owner);

function writeOwners(rows, owners, rosters, held, writer, deviceId) {
  const digests = ownerDigests(rows), visible = new Map();
  const pending = devicePendingConversationOwners(rows);
  for (const [owner, row] of owners) {
    if (pending.has(owner) || !currentThreads(rows, digests.get(owner) || [], writer, deviceId)) {
      // An unrelated metadata page must advance before a later agent-reset
      // page. Keep this owner's current paint until its raw generation catches up.
      const current = cachedFeedOwner(held, owner);
      if (current) visible.set(owner, current);
      continue;
    }
    advanceOwnerThreads(writer, deviceId, owner, rosters.get(owner)?.agents || row.agents);
    visible.set(owner, row);
    writer.set(deviceRoot(deviceId, "row", owner), row);
    if (rosters.has(owner)) writer.set(deviceRoot(deviceId, "project-agents", owner),
      { ...held("project-agents", owner), ...rosters.get(owner) });
  }
  return visible;
}

function advanceOwnerThreads(writer, deviceId, owner, agents) {
  for (const agent of agents) {
    const address = deviceRoot(deviceId, "thread", owner, agent.conversation_id || agent.id);
    const next = advanceCachedThread(writer.get(address)?.value, agent);
    if (next) writer.set(address, next);
  }
}

function removeUnclassifiedOwners(rows, owners, rosters, writer, deviceId) {
  for (const record of rows.values()) {
    const owner = sourceRow(record)?.owner_id;
    if (!owner) continue;
    if (!owners.has(owner)) writer.set(deviceRoot(deviceId, "row", owner), DELETE_CACHED_RECORD);
    if (!rosters.has(owner)) writer.set(deviceRoot(deviceId, "project-agents", owner), DELETE_CACHED_RECORD);
  }
}

function removeDeletedOwners(rows, owners, rosters, writer, deviceId) {
  const removed = [...rows.values()].filter((record) => ["agent", "owner_session"].includes(record.kind) && record.deleted)
    .map((record) => record.previousRow?.owner_id || (record.kind === "owner_session" ? record.key : null)).filter(Boolean);
  for (const owner of removed) if (!owners.has(owner)) {
    writer.set(deviceRoot(deviceId, "row", owner), DELETE_CACHED_RECORD);
    if (!rosters.has(owner)) writer.set(deviceRoot(deviceId, "project-agents", owner), DELETE_CACHED_RECORD);
  }
}

function writeAuxiliary(rows, selected, writer, deviceId, projects, snapshot) {
  if (snapshot || selected.some((record) => record.kind === "archived_worktree")) writer.set(deviceRoot(deviceId, "archive"),
    deviceArchive(rows, writer.get(deviceRoot(deviceId, "archive"))?.value, snapshot));
  if (snapshot && ![...rows.values()].some((record) => record.kind === "user_session" && !record.deleted)) {
    writer.set(deviceRoot(deviceId, "user-session"), DELETE_CACHED_RECORD);
  }
  writeSession(selected, writer, deviceId);
  writeIdentities(rows, selected, writer, deviceId, projects);
}

function writeSession(selected, writer, deviceId) {
  for (const record of selected.filter((record) => record.kind === "user_session")) {
    const address = deviceRoot(deviceId, "user-session"), held = writer.get(address)?.value;
    if (record.deleted) writer.set(address, DELETE_CACHED_RECORD);
    else if (!held || record.row.last_activity_ms >= held.last_activity_ms) writer.set(address, { ...held, ...record.row });
  }
}

function writeIdentities(rows, selected, writer, deviceId, projects) {
  for (const record of selected.filter((record) => record.kind === "identity")) {
    for (const [projectId, project] of projects) {
      const address = deviceRoot(deviceId, "tracker-summary-identity", projectId, record.key);
      const held = writer.get(address)?.value;
      if ((held?.read_order || 0) <= project.read.readOrder) writer.set(address,
        record.deleted ? DELETE_CACHED_RECORD : { identity: hydratedIdentity(rows, record, held?.identity), read_order: project.read.readOrder });
    }
  }
}

function hydratedIdentity(rows, record, held) {
  const agent = rows.get(deviceRecordId("agent", record.key))?.row;
  // SQL identities deliberately omit runtime availability and registry links.
  // Retain observed availability and hydrate the link from this paired agent.
  return { ...held, ...record.row, workspace_id: agent?.workspace_id ?? held?.workspace_id ?? record.row.workspace_id };
}

function acceptsPublication(held, options) {
  return options.accept() && currentCapture(options.captured, options.deviceId, options.active)
    && captureStillHeld(options, held)
    && (held[0]?.value?.cursor ?? null) === (options.expectedCursor ?? null);
}

function applyPublication(all, options) {
  const { addresses, projects, fragments, deviceId, records, response, snapshot, bridgeIdentity, cursor } = options;
  const held = all.slice(0, addresses.length);
  if (!acceptsPublication(held, options)) return null;
  let offset = addresses.length;
  for (const project of fragments) {
    project.context = project.fragment.context(all.slice(offset, offset + project.fragment.addresses.length));
    offset += project.fragment.addresses.length;
  }
  if (!currentProjects(projects)) return null;
  const rows = rawRows(addresses, held);
  const completeRecords = [...records, ...snapshotDeletions(rows, records, response, snapshot)];
  const selected = stageRecords(rows, completeRecords, response.incarnation);
  const writer = projectionWriter(addresses, held);
  if (!publicationRecordsCurrent(rows, selected, writer, options)) return null;
  for (const record of selected) writer.set(deviceRecordAddress(deviceId, record.kind, record.key), record);
  writePublicationProjections(rows, selected, writer, options);
  writer.set(cursor, cursorValue(response, held[0]?.value, bridgeIdentity, snapshot, records));
  return [...writer.values(), ...fragments.flatMap(({ fragment }) => fragment.addresses.map(() => null))];
}

function writePublicationProjections(rows, selected, writer, { deviceId, projects, snapshot }) {
  const changed = selected.length || snapshot;
  // An opening or a targeted wake can confirm the cursor without deltas.
  // Republish when its confirmed agent rows can repair the held view.
  if (changed || needsThreadProjection(rows, writer, deviceId)) {
    writeDirectories(rows, writer, deviceId, snapshot);
  }
  if (changed) {
    writeTasks(selected, writer, deviceId, projects);
    writeAuxiliary(rows, selected, writer, deviceId, projects, snapshot);
  }
}

function needsThreadProjection(rows, writer, deviceId) {
  for (const record of rows.values()) {
    if (record.kind !== "agent" || record.deleted) continue;
    const agent = record.row;
    const thread = writer.get(deviceRoot(deviceId, "thread", agent.owner_id, agent.conversation_id || agent.id))?.value;
    if (advancesCachedThread(thread, agent) || rosterBehindThread(writer, deviceId, agent, thread)) return true;
  }
  return false;
}

function rosterBehindThread(writer, deviceId, agent, thread) {
  if (!thread?.thread_id || agent.thread_id !== thread.thread_id) return false;
  return ["row", "project-agents"].some((kind) => {
    const held = cachedOwnerAgent(writer, deviceId, kind, agent);
    return advancesCachedThread(held, thread);
  });
}

function publicationRecordsCurrent(rows, selected, writer, options) {
  if (options.snapshot && !snapshotThreadsCurrent(options.captured, writer)) return false;
  return currentThreads(rows, selected, writer, options.deviceId);
}

function writeTasks(selected, writer, deviceId, projects) {
  for (const record of selected.filter((record) => record.kind === "inbox_task")) {
    const place = taskPlace(deviceId, record), project = projects.get(place.projectId);
    if (!project) continue; // A null registry link cannot address any SPA project cache.
    const summary = summaryAddress(place, record.key), held = writer.get(summary);
    // inbox_task membership ends on unwatch too; it cannot delete the task's
    // ordinary content or evict it from the independently maintained whole list.
    const incoming = record.deleted ? { ...sourceRow(record), ...held?.value?.task, watched: false } : record.row;
    if (!incoming?.id) continue;
    const taskRecord = { ...record, operation: "upsert", kind: "task", row: incoming };
    for (const address of [summary, taskAddress(deviceId, place.projectId, record.key)]) {
      writer.set(address, taskRecordValue(writer.get(address), taskRecord,
        { place, address, capture: { contentRead: project.read }, context: project.context }));
    }
    updateTaskList(writer, deviceId, place.projectId, record.key, summary, record.deleted);
  }
}

function updateTaskList(writer, deviceId, projectId, id, summary, removed) {
  const address = tasksAddress(deviceId, projectId), held = writer.get(address)?.value || {};
  const current = writer.next.get(addressKey(address)) || held;
  const task = writer.next.get(addressKey(summary))?.task;
  if (!task) return;
  const tasks = new Map((current.tasks || []).map((task) => [task.id, task]));
  if (removed && !tasks.has(id)) return;
  tasks.set(id, { ...tasks.get(id), ...task });
  writer.set(address, { ...current, tasks: [...tasks.values()] });
}

function currentCapture(capture, deviceId, active) {
  return active() && capture?.mutationEpoch === taskMutationEpoch(deviceId)
    && capture.pending === 0 && taskMutationsPending(deviceId) === 0;
}

function captureStillHeld({ captured, addresses, snapshot, records }, held) {
  const inboxTasks = snapshot && new Set(records.filter((record) => record.kind === "inbox_task").map((record) => record.key));
  return addresses.every((address, index) => !pushedSince(address, captured.fence)
    && (!dataKinds.has(address.kind) || capturedValueCurrent(captured, address, held[index], inboxTasks)));
}

// Opening an unwatched task can update its detail and summary without
// changing device membership. Require explicit nonmembership on both sides
// and exclude every task the snapshot could write, including tombstones.
function outsideInbox(address, held) {
  const task = held?.value?.task;
  return (address.kind === "tracker-summary" || address.kind === "tracker-task")
    && task?.watched === false && task.id === address.sub && task.project_id === address.entityId;
}

const unwatched = Symbol("unwatched");

function capturedOutsideInbox(capture, address, key) {
  if (capture.projections.get(key) === unwatched) return true;
  // A warm detail can predate the summary cache. The first summary must
  // agree with that exact detail, never infer nonmembership from absence.
  if (address.kind !== "tracker-summary" || capture.writes.has(key)) return false;
  const detail = taskAddress(address.deviceId, address.entityId, address.sub);
  return capture.projections.get(addressKey(detail)) === unwatched;
}

function capturedValueCurrent(capture, address, held, inboxTasks) {
  const key = addressKey(address), written = capture.writes.get(key) ?? null;
  if (written === recordWriteOf(held)) return true;
  if (inboxTasks && outsideInbox(address, held) && capturedOutsideInbox(capture, address, key)) {
    return !inboxTasks.has(address.sub)
      && !capture.writes.has(addressKey(deviceRecordAddress(address.deviceId, "inbox_task", address.sub)));
  }
  const owned = deviceOwnedProjection(address.kind, held?.value);
  // A record that did not exist at capture may since hold runtime
  // observations alone, which are still nothing the device owns.
  const before = written === null ? deviceOwnedProjection(address.kind, null) : capture.projections.get(key);
  return owned !== undefined && owned === before;
}

function captureProjections(addresses, held) {
  return new Map(addresses.flatMap((address, index) => {
    if (outsideInbox(address, held[index])) return [[addressKey(address), unwatched]];
    const projection = deviceOwnedProjection(address.kind, held[index]?.value);
    return held[index] && projection !== undefined ? [[addressKey(address), projection]] : [];
  }));
}

function currentProjects(projects) {
  return [...projects.values()].every(({ read, context }) => ["storeGeneration", "scopeGeneration", "retirementEpoch"]
    .every((key) => read.ticket?.[key] && read.ticket[key] === context[key]));
}

function digestNotRetired(held, incoming) {
  if (!held || !incoming.thread_id) return true;
  return !held.retired_thread_ids?.includes(incoming.thread_id)
    && BigInt(held.thread_generation_revision || 0) <= BigInt(incoming.thread_generation_revision || 0);
}

const cachedOwnerAgent = (writer, deviceId, kind, agent) => writer.get(deviceRoot(deviceId, kind, agent.owner_id))
  ?.value?.agents?.find((held) => held.id === agent.id);

function currentThreads(rows, selected, writer, deviceId) {
  return selected.filter((record) => !record.deleted && ["agent", "inbox_conversation"].includes(record.kind)).every((record) => {
    const incoming = record.row;
    const agent = rows.get(deviceRecordId("agent", incoming.agent_id || incoming.id))?.row;
    if (!agent) return true;
    const thread = writer.get(deviceRoot(deviceId, "thread", agent.owner_id, agent.conversation_id || agent.id))?.value;
    return [thread, cachedOwnerAgent(writer, deviceId, "row", agent), cachedOwnerAgent(writer, deviceId, "project-agents", agent)]
      .every((held) => digestNotRetired(held, incoming));
  });
}

function cursorValue(response, previous, bridgeIdentity, snapshot, records) {
  const head = snapshot ? response.watermark : response.head;
  return { incarnation: response.incarnation, cursor: response.cursor, head,
    appliedHead: response.continuation ? previous?.appliedHead ?? null : head,
    bridgeIdentity, bridge_epoch: response.bridge_epoch,
    snapshotRequired: !snapshot && (previous?.snapshotRequired === true || records.some((record) => record.operation === "invalidate")) };
}

export function createScopedDeviceSyncCache({ deviceId, scope, bridgeIdentity, active = () => true }) {
  const cursor = syncCursorAddress(deviceId, scope, "");
  async function capture() {
    const mutationEpoch = taskMutationEpoch(deviceId), pending = taskMutationsPending(deviceId), fence = pushFence();
    const addresses = (await cachedAddresses({ deviceId })).filter((address) => dataKinds.has(address.kind));
    const held = await readCanonicalCachedMany(addresses), rows = [...rawRows(addresses, held).values()];
    const projects = new Map();
    for (const projectId of capturedProjects(addresses, held, rows)) projects.set(projectId,
      await captureTaskContentRead({ deviceId, projectId }, { revalidate: "summary" }));
    const threadAddresses = captureThreadAddresses(deviceId, addresses, held);
    const threadRecords = await readCanonicalCachedMany(threadAddresses);
    const threads = new Map(threadAddresses.map((address, index) => [addressKey(address), { address, identity: threadIdentity(threadRecords[index]) }]));
    return { mutationEpoch, pending, fence, projects, threads, watchTasks: capturedWatchTasks(addresses, held), projections: captureProjections(addresses, held),
      writes: new Map(addresses.map((address, index) => [addressKey(address), recordWriteOf(held[index])])) };
  }
  async function publish({ records = [], capture: captured, expectedCursor, response, snapshot = false, accept = () => true }) {
    records = [...records, ...legacyWatchDeletions(captured.watchTasks, records, response, snapshot)];
    const existing = await cachedAddresses({ deviceId });
    const rawAddresses = existing.filter((address) => address.kind === "sync-device-record");
    const previous = [...rawRows(rawAddresses, await readCanonicalCachedMany(rawAddresses)).values()];
    const addresses = distinct([cursor, ...targetAddresses(deviceId, records, previous, existing, snapshot),
      ...[...captured.threads.values()].map(({ address }) => address)]);
    const projectIds = [...new Set([...captured.projects.keys(), ...knownProjects([...previous, ...records])])], projects = new Map();
    for (const projectId of projectIds) {
      const read = captured.projects.get(projectId) || await captureTaskContentRead({ deviceId, projectId }, { revalidate: "summary" });
      const ids = [...previous, ...records].filter((record) => record.kind === "inbox_task" && sourceRow(record)?.project_id === projectId).map((record) => record.key);
      projects.set(projectId, { read, fragment: taskContentFragment({ deviceId, projectId }, { watchTaskIds: ids }) });
    }
    const fragments = [...projects.values()], allAddresses = [...addresses, ...fragments.flatMap(({ fragment }) => fragment.addresses)];
    return mergeCachedRecordsTogether(allAddresses, (all) => applyPublication(all, { addresses, projects, fragments,
      deviceId, records, response, snapshot, bridgeIdentity, cursor, accept, captured, active, expectedCursor }));
  }
  async function reset({ capture: captured, expectedCursor, accept = () => true } = {}) {
    // An expired snapshot can have no cursor yet. A guarded, committed
    // no-op still admits the next lease, just as deleting an old cursor does.
    let admitted = false, committed = false;
    await mergeCachedRecordsTogether([cursor], ([held]) => {
      admitted = accept() && currentCapture(captured, deviceId, active)
        && (held?.value?.cursor ?? null) === (expectedCursor ?? null);
      return admitted ? [DELETE_CACHED_RECORD] : null;
    }, { onCommit: () => { committed = admitted; } });
    return committed;
  }
  return { capture, publish, reset, readCursor: async () => (await readCanonicalCached(cursor))?.value };
}
