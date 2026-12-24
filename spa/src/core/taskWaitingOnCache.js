// Successful task actions update every replica already used by task views.
// Lists and their per-row read fences move in the same cache transaction.
import { mergeCachedAtomically, mergeCachedRecordsTogether, readCached, recordWriteOf } from "./localCache.js";
import { nextTaskRead, readsAddress, withWritten } from "./taskReadOrder.js";
import {
  TRACKER_TASKS_KIND, TRACKER_TASKS_PAGE_KIND, taskAddress, preserveTaskFloors, preserveTaskReviewSummary,
} from "./trackerCache.js";
import { filterTasks, sortTasks } from "./trackerFilters.js";
import { assigneeKey } from "./trackerModel.js";
import { preserveTaskActionMarks, summaryTaskMutation, summaryAddress, withTaskWatchLineage } from "./taskSummaryCache.js";

import { observeTaskContent, reconcileTaskContent, withTaskContentComponents, taskContentHeaderBaseline, taskContentFragment, withTaskWatchIntentNote } from "./taskContentAuthority.js";
import { taskWatchLists, taskWatchSettlementFragment, retireTaskWatchOwnerStamp, terminalWatchNote, retireTaskWatchFacts, restorePageWatch } from "./taskWatchAuthority.js";
import { hasPendingTaskMutationBesidesReadThrough } from "./taskMutationFence.js";
import { clearTimelineAsks, timelineAskResolution } from "./taskTimelineWindow.js";
import { preserveUnobservedAskFacts } from "./taskSummaryProjection.js";

const newer = (held, incoming) => Date.parse(held?.updated_at) > Date.parse(incoming?.updated_at);

function actionTask(held, incoming, read, projection, options) {
  incoming = preserveUnobservedAskFacts(held, incoming);
  const selected = reconcileTaskContent(held, observeTaskContent(incoming, { contentRead: options.contentRead, coverage: "full" }), options);
  if (!selected.task) return { task: undefined, acceptedBody: false };
  const ordinary = preserveTaskReviewSummary(held, incoming, { readOrder: read, keepHeld: newer(held, incoming),
    allowMissing: !newer(held, incoming), baseRow: selected.task || held });
  const task = withTaskWatchLineage({ ...ordinary, read_through: projection.read_through,
    dismissed_through: projection.dismissed_through }, projection);
  return { task: retireTaskWatchOwnerStamp(task, options.watchOwner), acceptedBody: selected.acceptedBody };
}

/** An answer that says nothing of a history never read leaves it unknown. The
 *  record is stale, so unread keeps coming from the list until it is read. */
const cachedHistory = (timeline) => (timeline ? { timeline } : { timeline: [], stale: true });

function detailWithResponse(held, answer, read, projection, options) {
  const before = held?.task;
  const selected = actionTask(before, answer.task, read, projection, options);
  if (!selected.task?.id || !held && typeof selected.task.body !== "string") return null;
  const timeline = selected.acceptedBody && Object.hasOwn(answer, "timeline") ? answer.timeline : held?.timeline;
  const detail = preserveTaskFloors(held, { ...held, task: selected.task, ...cachedHistory(timeline) });
  const marks = actionDetailMarks(before, detail.task, selected.task);
  const next = { ...detail, task: withTaskContentComponents(marks, selected.task) };
  return applyDismissal(held, next, answer.dismissedAsk);
}

function applyDismissal(held, next, commentId) {
  if (!commentId) return next;
  const updated = { ...next, timeline_ask_resolution: timelineAskResolution(held) };
  return clearTimelineAsks(updated, next.task.has_pending_asks === false ? null : commentId);
}

function actionDetailMarks(held, detail, task) {
  const raw = { ...detail };
  for (const field of ["read_through", "watch_started_after", "dismissed_through"]) {
    if (Object.hasOwn(task, field)) raw[field] = task[field];
    else delete raw[field];
  }
  return preserveTaskActionMarks(held, raw, { watchAuthority: true });
}

function queryMatches(address, task) {
  if (address.kind === TRACKER_TASKS_KIND) return true;
  let params;
  try { params = JSON.parse(address.sub || "{}"); }
  catch { return false; }
  const filters = { ...params, assignee: typeof params.assignee === "object" ? assigneeKey(params.assignee) : params.assignee };
  return filterTasks([task], filters).length > 0;
}

function listWithResponse(address, held, task, read, projection, options) {
  const rows = held?.tasks || [];
  const prior = rows.find((row) => row.id === task.id);
  const selected = actionTask(prior, task, read, projection, options).task;
  if (!selected) return null;
  const incoming = preserveTaskActionMarks(prior, selected, { watchAuthority: true });
  const includes = queryMatches(address, incoming);
  if (!prior && (!includes || address.kind === TRACKER_TASKS_PAGE_KIND)) return null;
  const remaining = rows.filter((row) => row.id !== task.id);
  const next = preserveTaskReviewSummary(prior, incoming, { readOrder: read, allowMissing: true });
  return { columns: [], ...held, read_order: Math.max(held?.read_order || 0, read), tasks: sortTasks(includes ? [...remaining, next] : remaining) };
}

function validateTaskActionOrder(issuedRead) {
  if (issuedRead !== undefined && (!Number.isSafeInteger(issuedRead) || issuedRead <= 0)) throw new Error("Invalid task action dispatch order");
}

const olderAction = (note, issuedRead) => issuedRead === undefined
  ? Boolean(note?.action_read) : (note?.action_read || 0) > issuedRead;
const actionResponseNote = (held, taskId, read, actionRead, detail) => ({
  ...held, ...(detail ? withWritten(held, [taskId], read) : {}), ...(actionRead === undefined ? {} : { action_read: actionRead }),
});

function actionHeaderGuards(records, task, count, context) {
  const candidates = [records[0]?.value?.task, ...records.slice(1, count + 1).flatMap((record) =>
    (record?.value?.tasks || []).filter((row) => row.id === task.id))].filter(Boolean);
  const sameProject = candidates.filter((row) => !row.project_id || row.project_id === task.project_id);
  return { headerBarrier: taskContentHeaderBaseline(sameProject, context), headerGuards: sameProject };
}

function normalizedAction(summary, shared, guards) {
  const normalized = summary.reduce(shared, guards);
  return normalized?.[0]?.task?.id ? normalized : null;
}

export async function cacheTaskWaitingOnResponse(deviceId, projectId, answer, { accept = () => true, issuedRead, contentRead, watchOwner, readAcknowledgment } = {}) {
  const task = answer?.task;
  if (!acceptsActionStart(task, watchOwner, accept)) return false;
  if (!matchingWatchScope(watchOwner, deviceId, projectId, task.id)) return false;
  validateTaskActionOrder(issuedRead);
  const listed = await taskWatchLists({ deviceId, projectId });
  const addresses = [taskAddress(deviceId, projectId, task.id), ...listed, ...listed.map(readsAddress), taskWaitingOnGenerationAddress(deviceId, projectId), readsAddress(taskAddress(deviceId, projectId, task.id))];
  const read = await nextTaskRead();
  const summary = summaryTaskMutation({ deviceId, projectId }, task, read,
    { accept, fullTask: true, confirmedAction: issuedRead !== undefined, issuedRead, contentRead, rawObservation: true });
  const settlement = watchSettlement(watchOwner);
  const config = { addresses, listed, summary, settlement, watchOwner, accept, issuedRead, contentRead, answer, task, read, readAcknowledgment, published: false };
  const written = await mergeCachedRecordsTogether([...addresses, ...summary.addresses, ...(settlement?.addresses || [])],
    (records) => actionResponseValues(records, config));
  return publishAcknowledgedDismissal(written && config.published, addresses[0], answer.dismissedAsk, accept);
}

// A newer action may already own the task header. The exact dismissal is
// irreversible and can still clear its comment without overwriting that header.
function publishAcknowledgedDismissal(published, address, commentId, accept) {
  if (published || !commentId) return published;
  return mergeCachedAtomically(address, (held) => accept() && held?.task ? clearTimelineAsks(held, commentId) : null);
}

const watchSettlement = (owner) => owner ? taskWatchSettlementFragment(owner) : null;

const acceptsActionStart = (task, owner, accept) => Boolean(task?.id) && (Boolean(owner) || accept());

const matchingWatchScope = (owner, deviceId, projectId, taskId) => !owner || owner.scope.deviceId === deviceId
  && owner.scope.projectId === projectId && owner.taskId === taskId;

function actionResponseValues(all, config) {
  // A recovered transaction attempt owns its outcome; an aborted attempt
  // cannot turn a later cleanup-only commit into a publication receipt.
  config.published = false;
  const { addresses, summary, settlement, contentRead, accept } = config;
  const records = all.slice(0, addresses.length), shared = all.slice(addresses.length, addresses.length + summary.addresses.length);
  const context = summary.context(shared), note = records.at(-1);
  // The page holds its read marker mutation open through this commit. Read
  // markers cannot change watch lineage, so only other pending mutations fence
  // this acknowledgment's watch observation.
  if (config.readAcknowledgment) {
    context.localWatchPending = hasPendingTaskMutationBesidesReadThrough(addresses[0].deviceId);
  }
  const settled = reduceActionSettlement(settlement, all, addresses.length + summary.addresses.length,
    { context, note, contentRead, accept, watchSuccess: config.task });
  if (settlement && !settled) return null;
  if (settled) records[records.length - 1] = { ...note, value: settled.note };
  const cleanup = () => settled ? actionCleanup(records, shared, settled, config) : null;
  if (!actionDataAccepted(config, note, settled)) return cleanup();
  const after = settled || { context };
  const values = acceptedActionValues(records, shared, config, after.context, after.acknowledgment);
  if (!values) return cleanup();
  config.published = true;
  return [...values, ...(after.values || [])];
}

const reduceActionSettlement = (settlement, records, offset, options) => settlement?.reduce(records.slice(offset), options);

// A rejected full reply can retire its owner without publishing the reply.
function actionCleanup(records, shared, settled, { addresses, summary, read, accept }) {
  const restore = settled.owner.paintReplicas && settled.canRestore && !accept();
  const clean = (record, address) => restore
    ? settledWatchReplica(record?.value, settled.owner, true, read, address)
    : mapWatchReplica(record?.value, (task) => retireTaskWatchOwnerStamp(task, settled.owner));
  return [...records.map((record, index) => index === records.length - 1 ? settled.note : clean(record, addresses[index])),
    ...shared.map((record, index) => clean(record, summary.addresses[index])), ...settled.values];
}

const actionDataAccepted = (config, note, settled) => config.accept() && !olderAction(note?.value, config.issuedRead)
  && (!config.settlement || settled.canPublish);

function acceptedActionValues(records, shared, config, context, acknowledgment) {
  const { listed, task, summary, contentRead, answer, read, addresses, issuedRead, watchOwner } = config;
  const guards = actionHeaderGuards(records, task, listed.length, context);
  const normalized = normalizedAction(summary, shared, { ...guards, context, acknowledgment });
  if (!normalized) return null;
  if (watchOwner) normalized[0] = { ...normalized[0], task: retireTaskWatchOwnerStamp(normalized[0].task, watchOwner) };
  const projection = normalized[0].task;
  const detail = detailWithResponse(records[0]?.value, answer, read, projection, { context, contentRead,
    address: addresses[0], heldWritten: recordWriteOf(records[0]), headerBarrier: projection, headerGuards: guards.headerGuards, watchOwner });
  const lists = listed.map((address, index) => listWithResponse(address, records[index + 1]?.value, task, read, projection,
    { context, contentRead, address, heldWritten: recordWriteOf(records[index + 1]), headerBarrier: projection, headerGuards: guards.headerGuards, watchOwner }));
  const notes = lists.map((list, index) => list ? withWritten(records[listed.length + index + 1]?.value, [task.id], read) : null);
  return [detail, ...lists, ...notes, detail ? nextReverseGeneration(records.at(-2)?.value) : null,
    actionResponseNote(watchOwner ? terminalWatchNote(records.at(-1)?.value, watchOwner, "acknowledged") : records.at(-1)?.value, task.id, read, issuedRead, detail), ...normalized];
}

// Settlement touches only replicas already discoverable by the existing action
// cache. Copies missed by discovery consult the terminal note when admitted.
export async function cleanupTaskWatchMutation(owner, { rollback, accept, contentRead }) {
  const scope = owner.scope, { deviceId, projectId } = scope;
  const listed = await taskWatchLists({ deviceId, projectId });
  const replicas = [taskAddress(deviceId, projectId, owner.taskId), summaryAddress(scope, owner.taskId), ...listed];
  const noteAddress = readsAddress(replicas[0]), fragment = taskContentFragment(scope), settlement = taskWatchSettlementFragment(owner);
  const addresses = [...replicas, noteAddress, ...fragment.addresses, ...settlement.addresses];
  const read = await nextTaskRead();
  let restored = false;
  const written = await mergeCachedRecordsTogether(addresses, (records) => {
    restored = false;
    const note = records[replicas.length];
    const context = withTaskWatchIntentNote(fragment.context(records.slice(replicas.length + 1)), owner.taskId, note?.value);
    const watchSuccess = rollback ? null : { watched: owner.watched };
    const settled = settlement.reduce(records.slice(-settlement.addresses.length), { context, note, contentRead, accept, watchSuccess });
    if (!settled) return null;
    restored = Boolean(rollback && settled.canRestore);
    const values = replicas.map((address, index) => settledWatchReplica(records[index]?.value, settled.owner, restored, read, address));
    return [...values, settled.note, ...fragment.finish([]), ...settled.values];
  });
  return written && restored;
}

function mapWatchReplica(value, updateTask) {
  if (value?.task) {
    const task = updateTask(value.task);
    return task === value.task ? null : { ...value, task };
  }
  if (!value?.tasks) return null;
  const tasks = value.tasks.map(updateTask);
  return tasks.some((task, index) => task !== value.tasks[index]) ? { ...value, tasks } : null;
}

function settledWatchReplica(value, owner, restore, read, address) {
  const next = mapWatchReplica(value, (task) => settledWatchTask(task, owner, restore, address));
  if (!next) return null;
  if (next.tasks) return { ...next, read_order: next.read_order > owner.intentRead ? next.read_order : read };
  if (Object.hasOwn(next, "timeline")) return next;
  return { ...next, watch_uncertain: true, basis: undefined, basis_uncertain: true, needs_unread_refresh: next.task.watched !== false };
}

function settledWatchTask(task, owner, restore, address) {
  const clean = retireTaskWatchOwnerStamp(task, owner);
  if (clean === task || !restore || owner.metadataOnly) return clean;
  if (owner.paintReplicas) return restorePageWatch(clean, owner, address);
  if (owner.beforeWatched === null) return clean;
  const next = retireTaskWatchFacts({ ...clean, watched: owner.beforeWatched });
  for (const field of ["watch_started_after", "unread_count", "unread_mentions", "unread_agent_comments", "has_unread_transient_mentions", "session_started_ms", "last_activity_ms"]) delete next[field];
  return next;
}

export const taskWaitingOnBlocksAddress = (deviceId, projectId, taskId) => ({
  deviceId, entityId: projectId, kind: "task-waiting-on-blocks", sub: taskId,
});

// A project fence also covers reverse endpoints absent from a task's preview,
// and first pages still in flight when a push or forward mutation arrives.
export const taskWaitingOnGenerationAddress = (deviceId, projectId) => ({
  deviceId, entityId: projectId, kind: "task-waiting-on-generation",
});
const nextReverseGeneration = (held) => ({ generation: (held?.generation || 0) + 1 });

export function invalidateTaskWaitingOnBlocks(deviceId, projectId) {
  return mergeCachedAtomically(taskWaitingOnGenerationAddress(deviceId, projectId), nextReverseGeneration);
}

const dependencySignature = (detail) => JSON.stringify(detail?.task?.dependencies || null);

export async function captureTaskWaitingOnBlocksRead(deviceId, projectId, taskId) {
  const [detail, fence] = await Promise.all([
    readCached(taskAddress(deviceId, projectId, taskId)),
    readCached(taskWaitingOnGenerationAddress(deviceId, projectId)),
  ]);
  return { detailSignature: dependencySignature(detail?.value), readOrder: await nextTaskRead(), reverseGeneration: fence?.value?.generation || 0 };
}

export async function readTaskWaitingOnBlocks(deviceId, projectId, taskId) {
  const [pages, detail, fence] = await Promise.all([
    readCached(taskWaitingOnBlocksAddress(deviceId, projectId, taskId)),
    readCached(taskAddress(deviceId, projectId, taskId)),
    readCached(taskWaitingOnGenerationAddress(deviceId, projectId)),
  ]);
  const held = pages?.value;
  if (!held || held.reverse_generation !== (fence?.value?.generation || 0) || held.detail_signature !== dependencySignature(detail?.value)) return null;
  return { blocks: held.blocks, next_cursor: held.next_cursor };
}

export function cacheTaskWaitingOnBlocks(deviceId, projectId, taskId, answer, options = {}) {
  const addresses = [taskWaitingOnBlocksAddress(deviceId, projectId, taskId), taskAddress(deviceId, projectId, taskId), taskWaitingOnGenerationAddress(deviceId, projectId)];
  return mergeCachedRecordsTogether(addresses, ([pages, detail, fence]) => reverseWithResponse(pages?.value, detail?.value, answer, options, fence?.value?.generation || 0));
}

function acceptsReverseRead(held, signature, { detailSignature, readOrder = 0, accept = () => true }) {
  return accept() && (detailSignature === undefined || detailSignature === signature)
    && (!readOrder || readOrder >= (held?.read_order || 0));
}

function reverseWithResponse(held, detail, answer, options, generation) {
  const signature = dependencySignature(detail);
  if (options.reverseGeneration !== undefined && options.reverseGeneration !== generation) return null;
  if (!acceptsReverseRead(held, signature, options)) return null;
  const base = reversePageBase(held, detail, signature, generation);
  if (options.cursor && base.next_cursor !== options.cursor) return null;
  const blocks = mergeReverseBlocks(options.cursor ? base.blocks : [], answer);
  return [{ ...reverseRecord(blocks, answer, signature, held, options.readOrder), reverse_generation: generation }, null, null];
}

function mergeReverseBlocks(prior, answer) {
  const blocks = new Map(prior.map((row) => [row.task_id, row]));
  for (const row of answer?.blocks || []) blocks.set(row.task_id, row);
  return [...blocks.values()];
}

function reverseRecord(blocks, answer, signature, held, readOrder) {
  return { blocks, next_cursor: answer?.next_cursor || null,
    detail_signature: signature, read_order: Math.max(readOrder || 0, held?.read_order || 0) };
}

function reversePageBase(held, detail, signature, generation) {
  if (held?.detail_signature === signature && held.reverse_generation === generation) return held;
  const dependencies = detail?.task?.dependencies || {};
  return { blocks: dependencies.blocks || [], next_cursor: dependencies.blocks_next_cursor || null };
}
