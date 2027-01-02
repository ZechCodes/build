// Shared watch coordination is independent of ordinary content and server
// bases. Missing/reset coordination is unknown, never proof of no live owner.
import { loadTaskWaiting } from "./appChunks.js";
import { cachedAddresses, DELETE_CACHED_RECORD, mergeCachedRecordsTogether, readCached } from "./localCache.js";
import { watchIntentBinding, withTaskWatchIntent, sameWatchIntent, reconcileTaskWatchIntent, selectTaskWatchIntentGuard } from "./taskWatchIntents.js";
import { withTaskWatchIntentNote } from "./taskContentAuthority.js";
import { randomToken, recordKey } from "./idbRecords.js";
import { allocateTaskContentRead, readsAddress, withWritten, TASK_READ_COUNT_ADDRESS, TASK_CONTENT_GENERATION_ADDRESS,
  taskContentScopeAddress, taskWatchControlAddress, taskWatchControlUncertain } from "./taskReadOrder.js";
export { taskWatchControlAddress };
import { TASK_WATCH_CACHE, TASK_FAMILY_CACHE } from "./taskWatchFacts.js";
import { TRACKER_TASKS_KIND, TRACKER_TASKS_QUERY_KIND, TRACKER_TASKS_PAGE_KIND } from "./trackerCache.js";
import { summaryAddress } from "./taskSummaryCache.js";
import { newestTimelineMark } from "./taskTimelineWindow.js";
export { TASK_WATCH_CACHE, TASK_FAMILY_CACHE };
const catalogueAddress = ({ deviceId, projectId }) => ({ deviceId, entityId: projectId, kind: "tracker-tasks" });
const detailAddress = ({ deviceId, projectId }, taskId) => ({ deviceId, entityId: projectId, kind: "tracker-task", sub: taskId });
export async function taskWatchLists({ deviceId, projectId }) {
  // Resolve the constants lazily through this function, alongside trackerCache's
  // existing imports of the watch authority.
  const kinds = [TRACKER_TASKS_KIND, TRACKER_TASKS_QUERY_KIND, TRACKER_TASKS_PAGE_KIND];
  const listed = (await cachedAddresses({ deviceId, entityId: projectId })).filter(({ kind }) => kinds.includes(kind));
  if (!listed.some(({ kind }) => kind === TRACKER_TASKS_KIND)) listed.push(catalogueAddress({ deviceId, projectId }));
  return listed;
}

async function pageWatchReplicas(scope, taskId) {
  const listed = await taskWatchLists(scope);
  return [detailAddress(scope, taskId), summaryAddress(scope, taskId), ...listed.filter(({ kind }) => kind !== TRACKER_TASKS_KIND)];
}

const ownerAddress = (owner) => ({ deviceId: owner.scope.deviceId, entityId: "", kind: "task-watch-owner",
  sub: JSON.stringify(owner.paintReplicas ? [owner.scope.projectId, "page", owner.taskId] : [owner.scope.projectId, owner.id]) });
const taskNote = (scope, taskId) => readsAddress(detailAddress(scope, taskId));
const controlIds = ["generation", "pendingGeneration", "watchRetirementEpoch"];
const validCount = (value) => Number.isSafeInteger(value) && value >= 0;
const validBlindEpoch = (value) => typeof value?.blindRetirementEpoch === "string" && value.blindRetirementEpoch.length > 0;
const validControl = (value) => Boolean(value && validCount(value.pendingCount)
  && controlIds.every((key) => typeof value[key] === "string" && value[key]));

export function blindTaskWatchChanged(before, after) {
  return Boolean(before && before.id === after?.id && ((before.watched === true) !== (after.watched === true)
    || Object.hasOwn(before, "watch_started_after") !== Object.hasOwn(after, "watch_started_after")
    || !Object.is(before.watch_started_after, after.watch_started_after)));
}

// An absent or lineage-less replica has no prior boolean, but an exact same-task
// intent can still receive an older acknowledgment. Only that current binding
// makes explicit unowned watch paint a blind-interference event.
export function blindTaskWatchInterference(scope, before, after, context) {
  if (blindTaskWatchChanged(before, after)) return true;
  if (!explicitUnavailableWatch(before, after) || !positiveWatchPending(context)) return false;
  const protection = selectTaskWatchIntentGuard(scope, after.id, [], context.watchIntentOf?.(after.id), context);
  return Boolean(protection.pending);
}

function explicitUnavailableWatch(before, after) {
  if (typeof after?.watched !== "boolean") return false;
  return before == null || before.id === after.id && typeof before.watched !== "boolean";
}
const positiveWatchPending = (context) => Number.isSafeInteger(context?.watchPendingCount) && context.watchPendingCount > 0;

export function retireTaskWatchFacts(task) {
  const next = { ...task };
  delete next[TASK_WATCH_CACHE]; delete next[TASK_FAMILY_CACHE];
  return next;
}

export function retireTaskWatchOwnerStamp(task, owner) {
  if (!task || !owner) return task;
  return reconcileTaskWatchIntent(owner.scope, task, null, null, { exactOwner: owner }).task;
}

export async function readTaskWatchState(scope) {
  const control = (await readCached(taskWatchControlAddress(scope)))?.value;
  const valid = validControl(control);
  return { pendingCount: valid ? control.pendingCount : null,
    watchEpoch: valid ? control.watchRetirementEpoch : null,
    pendingGeneration: valid ? control.pendingGeneration : null,
    controlGeneration: valid ? control.generation : null,
    uncertain: !valid || taskWatchControlUncertain(control),
    eligible: valid && validBlindEpoch(control) && control.uncertain === false && control.pendingCount === 0 };
}

const validScope = (scope) => ["deviceId", "projectId"].every((key) => typeof scope?.[key] === "string" && scope[key].length > 0);
function validateBegin(scope, taskId, watched, metadataOnly, paintReplicas) {
  if (!validScope(scope) || typeof taskId !== "string" || !taskId) throw new Error("Invalid watch mutation scope");
  const validValue = paintReplicas ? watched === undefined && !metadataOnly : typeof watched === "boolean";
  if (!validValue || typeof metadataOnly !== "boolean" || typeof paintReplicas !== "boolean") {
    throw new Error("Expected explicit watch mutation intent");
  }
}

const latestIntent = (note) => note?.value?.latest_watch_intent;
const ownedIntent = (owner, note) => sameWatchIntent(watchIntentBinding(owner), latestIntent(note));

export async function beginTaskWatchMutation(scope, taskId, { watched, metadataOnly = false, paintReplicas = false, accept = () => true } = {}) {
  validateBegin(scope, taskId, watched, metadataOnly, paintReplicas);
  const intent = { id: randomToken(), scope: { deviceId: scope.deviceId, projectId: scope.projectId }, taskId,
    metadataOnly, paintReplicas, watched };
  const catalogue = catalogueAddress(scope);
  const replicas = paintReplicas ? await pageWatchReplicas(scope, taskId) : [];
  const addresses = [TASK_READ_COUNT_ADDRESS, TASK_CONTENT_GENERATION_ADDRESS, taskContentScopeAddress(scope),
    taskWatchControlAddress(scope), catalogue, readsAddress(catalogue), taskNote(scope, taskId), ownerAddress(intent), ...replicas];
  let owner = null;
  const written = await mergeCachedRecordsTogether(addresses, ([count, store, domain, watch, ...records]) => {
    owner = null;
    if (!accept()) return null;
    const allocation = allocateTaskContentRead(count, store, domain, watch);
    if (!allocation || !validOwnerAllocation(allocation.ticket, store, domain)) return null;
    const { readOrder, storeGeneration, scopeGeneration } = allocation.ticket;
    const candidate = { ...intent, intentRead: readOrder, storeGeneration, scopeGeneration };
    const control = watch ? watch.value : allocation.values[3];
    const values = registerWatchOwner(records, control, candidate, catalogue, replicas);
    if (!values) return null;
    owner = candidate;
    return [...allocation.values.slice(0, 3), ...values];
  });
  return written ? owner : null;
}

const validOwnerAllocation = (ticket, store, domain) => (!store || store.value?.generation === ticket.storeGeneration)
  && (!domain || domain.value?.generation === ticket.scopeGeneration);

const watchedRow = (catalogue, id) => catalogue?.tasks?.find((task) => task.id === id);
const canRegister = (control, existing, note, owner) => validControl(control)
  && validBlindEpoch(control) && control.pendingCount < Number.MAX_SAFE_INTEGER && (!existing || owner.paintReplicas)
  && (latestIntent(note)?.intentRead || 0) <= owner.intentRead;

function registerWatchOwner([catalogue, note, task, heldOwner, ...replicas], control, owner, catalogueKey, addresses) {
  if (!canRegister(control, heldOwner, task, owner)) return null;
  const list = catalogue?.value;
  bindOwnerControl(owner, control, list);
  const previous = heldOwner?.value;
  const pageWrites = owner.paintReplicas ? pageWatchWrites(owner, previous, list, replicas, catalogueKey, addresses) : [];
  if (!pageWrites) return null;
  return [...registrationValues(list, note?.value, task?.value, owner, control, previous), ...pageWrites];
}

function bindOwnerControl(owner, control, catalogue) {
  const row = watchedRow(catalogue, owner.taskId);
  Object.assign(owner, { controlGeneration: control.generation, pendingGeneration: control.pendingGeneration,
    beforeWatched: row ? row.watched === true : null, blindRetirementEpoch: control.blindRetirementEpoch });
}

function pageWatchWrites(owner, previous, catalogue, replicas, catalogueKey, addresses) {
  const values = replicas.map((record) => record?.value), detail = values[0]?.task;
  if (detail?.id !== owner.taskId) return null;
  owner.watched = detail.watched !== true;
  // The bridge counts a new watch from the moment it starts. Until it answers,
  // the newest entry known at the press stands in for that moment.
  owner.startsAfter = owner.watched ? newestTimelineMark(values[0]) : null;
  const hasPrevious = samePageWatchLifetime(owner, previous);
  owner.priorWatch = hasPrevious ? previous.priorWatch
    : priorPageWatch(owner.taskId, [catalogueKey, ...addresses], [catalogue, ...values]);
  owner.priorWatchOrder = hasPrevious ? previous.priorWatchOrder : 0;
  return values.map((value) => paintWatchReplica(value, owner));
}

const samePageWatchLifetime = (owner, other) => owner.paintReplicas && Boolean(other?.paintReplicas)
  && sameIntentLifetime(owner, other) && owner.blindRetirementEpoch === other.blindRetirementEpoch;

const watchLineage = ["watched", "watch_started_after"];
const watchCounters = ["unread_count", "unread_mentions", "unread_agent_comments", "has_unread_transient_mentions", "session_started_ms", "last_activity_ms"];

function priorPageWatch(taskId, addresses, values) {
  return Object.fromEntries(addresses.flatMap((address, index) => {
    const row = values[index]?.task || watchedRow(values[index], taskId);
    if (!row) return [];
    return [[recordKey(address), taskWatchLineage(row)]];
  }));
}

const taskWatchLineage = (task) => Object.fromEntries(watchLineage
  .filter((field) => Object.hasOwn(task, field)).map((field) => [field, task[field]]));

export function restorePageWatch(task, owner, address) {
  const prior = owner.priorWatch?.[recordKey(address)] ?? owner.priorWatch?.[recordKey(detailAddress(owner.scope, owner.taskId))];
  const restored = retireTaskWatchFacts(task);
  for (const field of [...watchLineage, ...watchCounters]) delete restored[field];
  return { ...restored, ...prior };
}

function paintWatchReplica(held, owner) {
  if (held?.task) {
    const task = paintWatchTask(held.task, owner);
    if (task === held.task) return null;
    if (Object.hasOwn(held, "timeline")) return { ...held, task };
    return { ...held, task, watch_uncertain: true, basis_uncertain: true, needs_unread_refresh: task.watched };
  }
  return paintWatchList(held, owner);
}

function registrationValues(catalogue, note, taskNote, owner, control, previous) {
  const stamp = { ...watchIntentBinding(owner), disposition: "pending" };
  // The same task's page presses share one owner slot and one pending count.
  const added = matchingControl(previous, control) ? 0 : 1;
  const list = owner.metadataOnly ? null : paintWatchList(catalogue, owner);
  const next = list ? { ...list, read_order: Math.max(list.read_order || 0, owner.intentRead) } : null;
  return [{ ...control, pendingCount: control.pendingCount + added, watchRetirementEpoch: randomToken() },
    next, next ? withWritten(note, [owner.taskId], owner.intentRead) : null,
    { ...taskNote, latest_watch_intent: stamp }, owner];
}

function paintWatchList(held, owner) {
  if (!watchedRow(held, owner.taskId)) return null;
  return { ...held, tasks: held.tasks.map((task) => paintWatchTask(task, owner)) };
}

function paintWatchTask(task, owner) {
  if (task.id !== owner.taskId) return task;
  const next = retireTaskWatchFacts(withTaskWatchIntent({ ...task, watched: owner.watched }, watchIntentBinding(owner)));
  for (const field of watchCounters) delete next[field];
  if (owner.paintReplicas) delete next.watch_started_after;
  if (owner.startsAfter) next.watch_started_after = owner.startsAfter;
  return next;
}

const ownerFields = ["id", "taskId", "intentRead", "metadataOnly", "paintReplicas", "watched", "beforeWatched", "storeGeneration", "scopeGeneration", "controlGeneration", "pendingGeneration", "blindRetirementEpoch"];
const matchingOwner = (owner, record) => Boolean(record?.value
  && ownerFields.every((key) => record.value[key] === owner[key])
  && ["deviceId", "projectId"].every((key) => record.value.scope?.[key] === owner.scope[key]));

const matchingControl = (owner, control) => validControl(control) && control.pendingCount > 0
  && control.generation === owner?.controlGeneration && control.pendingGeneration === owner.pendingGeneration;

export async function admitTaskPageWatchDispatch(owner, contentRead, accept) {
  const address = taskNote(owner.scope, owner.taskId);
  const binding = watchIntentBinding(owner);
  const written = await mergeCachedRecordsTogether([address, ownerAddress(owner)], ([note, slot]) => {
    if (!accept() || !matchingOwner(owner, slot) || !ownedIntent(owner, note)) return null;
    if ((note.value.page_watch_dispatch?.intentRead || 0) >= owner.intentRead) return null;
    return [{ ...note.value, page_watch_dispatch: binding }, null];
  }, { notify: false });
  return written ? { ...contentRead, pageWatchDispatch: binding } : null;
}

const sameIntentLifetime = (owner, intent) => ["storeGeneration", "scopeGeneration", "controlGeneration", "pendingGeneration"]
  .every((key) => owner[key] === intent[key]);

/** Pure settlement fragment: exact owner cleanup and the post-settlement
 * fence commit beside the action's existing replicas. Cleanup authority is
 * distinct from permission to publish data from a retired session/scope. */
export function taskWatchSettlementFragment(owner) {
  return { addresses: [taskWatchControlAddress(owner.scope), ownerAddress(owner)],
    reduce: (records, options) => reduceWatchSettlement(owner, records, options) };
}

function reduceWatchSettlement(owner, [control, record], options) {
  if (!matchingControl(owner, control?.value)) return null;
  if (!matchingOwner(owner, record)) return advancePageWatchRollback(owner, record?.value, control.value, options);
  return settleExactWatchOwner(record.value, control.value, options);
}

function settleExactWatchOwner(trusted, control, { context, note, contentRead, watchSuccess, accept = () => true }) {
  const next = { ...control, pendingCount: control.pendingCount - 1, watchRetirementEpoch: randomToken() };
  const disposition = trusted.paintReplicas && watchSuccess && accept() ? "acknowledged" : "rejected";
  const terminalNote = terminalWatchNote(note?.value, trusted, disposition);
  const after = withTaskWatchIntentNote(settledWatchContext(context, next), trusted.taskId, terminalNote);
  const permissions = watchSettlementPermissions(trusted, control, { context, note, contentRead, accept, after });
  return { values: [next, DELETE_CACHED_RECORD], context: after, owner: trusted, note: terminalNote, ...permissions };
}

// An earlier RPC can succeed while a later press already paints the task.
// Its reply only moves the later owner's rollback baseline.
function advancePageWatchRollback(owner, current, control, { contentRead, watchSuccess, accept = () => true }) {
  if (watchSuccess?.watched !== owner.watched || !accept() || !supersededPageWatch(owner, current, control)) return null;
  if (!sameWatchIntent(contentRead?.pageWatchDispatch, watchIntentBinding(owner))) return null;
  const prior = taskWatchLineage(watchSuccess);
  const priorWatch = Object.fromEntries(Object.keys(current.priorWatch).map((key) => [key, prior]));
  return { owner, values: [null, { ...current, priorWatch, priorWatchOrder: owner.intentRead }] };
}

function supersededPageWatch(owner, current, control) {
  return samePageWatchLifetime(owner, current) && matchingBlindEpoch(owner, control)
    && owner.intentRead < current.intentRead && owner.intentRead > (current.priorWatchOrder || 0);
}

function watchSettlementPermissions(owner, control, { context, note, contentRead, accept, after }) {
  const liveData = currentOwnerData(owner, context);
  const eligible = accept() && liveData && ownedIntent(owner, note);
  const canPublish = eligible && validOwnerRead(owner, contentRead, after);
  const acknowledgment = canPublish && capturedOwnerWatchCurrent(owner, contentRead, control)
    ? watchAcknowledgment(owner, contentRead, after) : null;
  // An exact page stamp can undo its own display change after the sending
  // session retires. The same cache lifetime and blind fence still apply.
  return { acknowledgment, canRestore: (owner.paintReplicas ? liveData : eligible) && matchingBlindEpoch(owner, control), canPublish };
}

export function terminalWatchNote(note, owner, disposition) {
  return sameWatchIntent(note?.latest_watch_intent, watchIntentBinding(owner))
    ? { ...note, latest_watch_intent: { ...watchIntentBinding(owner), disposition } } : note;
}

const currentOwnerData = (owner, context) => owner.storeGeneration === context.storeGeneration
  && owner.scopeGeneration === context.scopeGeneration;
const matchingBlindEpoch = (owner, control) => validBlindEpoch(owner) && owner.blindRetirementEpoch === control.blindRetirementEpoch;
const settledWatchContext = (context, control) => ({ ...context, watchGeneration: control.generation,
  watchRetirementEpoch: control.watchRetirementEpoch, watchPendingCount: control.pendingCount,
  watchUncertain: taskWatchControlUncertain(control) });

// Admission epochs also rotate for other owners. Only a verified own reply
// can use the independently captured blind fence; ordinary reads cannot.
const capturedOwnerWatchCurrent = (owner, read, control) => matchingBlindEpoch(owner, control)
  && read.ticket.watchBlindRetirementEpoch === owner.blindRetirementEpoch
  && read.ticket.watchPendingGeneration === owner.pendingGeneration;

function validOwnerRead(owner, contentRead, context) {
  const ticket = contentRead?.ticket;
  return Number.isSafeInteger(contentRead?.readOrder) && contentRead.readOrder > owner.intentRead
    && ["storeGeneration", "scopeGeneration", "watchGeneration"].every((key) => ticket?.[key] && ticket[key] === context[key]);
}

function watchAcknowledgment(owner, contentRead, context) {
  return { ownerId: owner.id, taskId: owner.taskId, readOrder: contentRead.readOrder, intentRead: owner.intentRead,
    storeGeneration: context.storeGeneration, scopeGeneration: context.scopeGeneration, watchGeneration: context.watchGeneration,
    watchRetirementEpoch: context.watchRetirementEpoch };
}

/** A watch reply for exactly this task and press, with its watch state spelled
 * out, or null. A full bridge task omits `watched` when it is off, so only an
 * absent key reads as false; a present value must be the boolean asked for. */
export function fullTaskWatchAnswer(answer, { taskId, projectId, watched }) {
  const task = answer?.task;
  if (task?.id !== taskId || task.project_id !== projectId || typeof task.body !== "string") return null;
  const answered = Object.hasOwn(task, "watched") ? task.watched : false;
  return answered === watched ? { ...answer, task: { ...task, watched } } : null;
}

const ownerWatchAnswer = (owner, answer) => fullTaskWatchAnswer(answer,
  { taskId: owner.taskId, projectId: owner.scope.projectId, watched: owner.watched });

// Matching full acknowledgments use the action cache's one shared transaction.
// Malformed/no-task answers only release their own pending owner; they cannot
// establish a watch observation or fabricate a full canonical response.
export async function settleTaskWatchMutation(owner, { answer, contentRead, rollback = false, accept = () => true } = {}) {
  if (!owner?.id || !owner.scope) return false;
  const matched = rollback ? null : ownerWatchAnswer(owner, answer);
  if (matched) {
    const { cacheTaskWaitingOnResponse } = await loadTaskWaiting();
    return cacheTaskWaitingOnResponse(owner.scope.deviceId, owner.scope.projectId, matched,
      { contentRead, issuedRead: contentRead?.readOrder, accept, watchOwner: owner });
  }
  const { cleanupTaskWatchMutation } = await loadTaskWaiting();
  return cleanupTaskWatchMutation(owner, { rollback, accept, contentRead });
}
