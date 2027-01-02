import { readProjectColumns } from "./projectColumnsCache.js";
import { commitPatchParams } from "./commitDiffTarget.js";
// The cache's sync layer: the one reader of the wire.
//
// Every surface paints from the cache and subscribes to it. Nothing above this
// module calls the bridge for a read. Advertised durable scopes delegate a
// 30-second head check to the scoped engine. Two things fill the cache:
//
//   the ordered sync   a bounded pass, in a fixed order, when a session is
//                      greeted, when one reconnects, and when the tab comes
//                      back. Never a full pull: every read past the lists is
//                      either a small whole shape or a cursored delta.
//   the pushes         three subscriptions per device carry bodies, and this
//                      module writes them where the views are already looking.
//
// The sync lock selects the usual writer. A bounded timeout admits recovery
// beside a frozen holder; atomic cursor comparisons protect competing workers.
// Every tab reads the same database and hears writes (core/localCache.js).
//
// Everything here is fire-and-forget against the cache and forgiving of the
// wire: a failed read is a cold record, never an error the user sees.
//
// # The order, and why it is an order
//
// Scoped ownership reads only mounted conversations and checkout panes after
// directory recovery. Legacy lists land independently, then the open checkout,
// inbox conversations and tasks, then background checkout warming. The phase
// planner re-evaluates the route between reads and at background wire boundaries.
//
// # Subscribed before it reads
//
// The bridge starts a subscription empty and records a change only for the
// subscriptions it holds when the change happens. So a pass takes its
// subscriptions out before it asks for anything, and whatever changes after
// the bridge holds them is pushed (#142). A subscription that lands after the
// pass's reads were asked — a device with nothing cached reads at once, and a
// subscribe can outlast the wait — leaves a gap behind it, so its landing is
// followed by a repair of already-read subscription records
// (`subscriptionLanded`). A push can overtake the
// read it followed, so a read never writes over a record a push wrote after it
// was asked, or under an entity a push took away since (core/pushFence.js).

import { captureScopedSync, deviceScopedSyncOwns, lazyViewReadsEnabled, projectScopedSyncOwns, reconcileScopedSyncRuntime, startScopedSyncRuntime,
  stopScopedSyncRuntime, wakeScopedSync, wakeScopedSyncChanges } from "./scopedSyncRuntime.js";
import { enrichDeviceRuntimeState, enrichDeviceRuntimeBoard, hasDeviceRuntimeCollections } from "./scopedDeviceRuntime.js";
import { refreshReadState } from "./readStateRepair.js";
import { discoverRosterThreads, discoverSyncOwnership, emptySyncDiscovery, queueSuccessor, readsSyncGroup as readsGroup, requiredSuccessorGroups, syncReadGroup } from "./syncSuccessors.js";
import { syncDiagnostics } from "./syncDiagnostics.js";
import { updateRosterSelection } from "./syncRosterSelection.js";
import { isRestoringInPlace } from "./connectionStatusModel.js";
import { threadHistoryStart, trimThreadHistory } from "./threadRetention.js";
import { projectTerminalRpc } from "./projectTerminalRpc.js";
import { projectTerminalScopes, writeProjectTerminalRoster } from "./projectTerminalCache.js";
import { directoryCacheId } from "./directoryScope.js";
import { captureGitPush, missingGitPushData, storeGitPush } from "./gitPushCache.js";
import { projectRosterRows } from "./projectRosterFeed.js";
import { projectAgentListParams, projectAgentsAddress, projectRosterObservation, projectsWithAgentRosters, syncProjectAgents, validProjectRoster } from "./projectAgentsCache.js";
import { trailingRead } from "./trailingRead.js";
import { combinePushItems, createPushQueue } from "./pushQueue.js";
import { captureVisibleSyncThread, subscribeThreadReaders, subscribeSyncReads, visibleSyncThread, visibleSyncReads } from "./syncVisibleScopes.js";
import { createSyncPhases } from "./syncPhases.js";
import { applyDirectoryHint, fileTouchedByHint, markFileBodiesStale, normalizedDirectoryHint } from "./directoryPages.js";
import { createBackgroundStreams } from "./syncBackgroundStreams.js";
import { createTaskPhases, taskReadScope } from "./syncTaskPhases.js";
import { createTaskReadQueue } from "./serialTaskReads.js";
import { readSyncEnvironments, readSyncLists } from "./syncLists.js";
import { admitEnvironmentListWrite, writeCachedEnvironments } from "./environmentCache.js";
import { visibleReadsSettled, trackVisibleRead } from "./visibleReadPriority.js";
import { App } from "../appState.js";
import { contextFor, liveContexts, onDeviceStateChanged } from "./deviceContexts.js";
import { bridgeCapabilities, onSubscriptionHeld, subscriptionsSettledFor, watchChanges } from "./changeEvents.js";
import { entityDataInvalidatedSince, entityChangedSince, forgetPushes, noteEntityCacheChange, noteGitDelivery, notePush, pushFence, pushedSince, removedSince } from "./pushFence.js";
import { cacheableEntityIds, inboxEntries, isFinishedState, routedEntityId } from "./inbox.js";
import { cachedRouteEntityId } from "./cachedRows.js";
import { entityIdOf } from "./entityId.js";
import { FEED_COLLECTIONS, liveFeedSnapshot, stampProject, stampRow, stampWorkspace, workspaceSummaries } from "./feedMerge.js";
import { THREAD_RECORD_KIND } from "./thread.js";
import { reconcileConversationGeneration, reconcileConversationGenerations, resetAliasesInRow } from "./conversationReset.js";
import { writeConversationFeed } from "./conversationFeedReset.js";
import { unreadPageCursor } from "./chatReadReporter.js";
import { followProjectedView, patchViewItems, validViewItems } from "./liveProjectedView.js";
import { createThreadCatchups } from "./threadCatchups.js";
import { acknowledgeThreadCoverage, syncThreadWindow, threadWindow } from "./threadSync.js";
import { replaceSessionList, sessionListObservation, updateSessionSummary } from "./sessionListCache.js";
import {
  cachedAddresses,
  cachedEntityIds,
  cachedSubKeys,
  deleteCached,
  evictEntity,
  mergeCached,
  mergeCachedAtomically,
  mergeCachedRecordsTogether,
  mergeCachedTogether,
  readCached,
  readCachedMany,
  recordWriteOf,
  subscribeCache,
  updateCachedFeed,
  writeCached,
} from "./localCache.js";
import { TASK_RECORD_KIND } from "./taskCache.js";
import { tasksAddress, tasksRecord, readTasksRecord, writeTasksRecord, preserveTaskReviewSummary } from "./trackerCache.js";
import { foldTasksPage, pagesTasks, pullTaskPages } from "./trackerPages.js";
import { captureTaskContentRead, observeTaskContent } from "./taskContentAuthority.js";
import { refreshCachedReviews } from "./taskReviewCache.js";
import { writeListedUserSession } from "./userSessionCache.js";
import { inboxPushKinds } from "./trackerPush.js";
import {
  FILE_RECORD_KIND,
  cacheFileBody,
  filePageReader,
  filePagesReadable,
  evictWorkspaceData,
  expireWorkspacesData,
  isWorkspaceDataKind,
  withinBytes,
} from "./cacheLifetime.js";
import {
  surfaceSessionGeneration,
  surfacesCacheAddress,
  surfacesFingerprint,
  surfacesRecord,
} from "./surfacesCache.js";
import { coordinatedRead, requestPriorityFields, rpcReadKey } from "./readRequests.js";
import { onSyncReturn } from "./visibility.js";
import { dropBodyPages } from "./bodyPages.js";
import { isMediaPath } from "./fileViewer.js";
import { readFileAsset } from "./previewAsset.js";
import { fileTextAssetPages, readFileTextAsset, retryFileVersion } from "./fileTextAssets.js";
import { writeUsageLimits } from "./usageLimits.js";
import { prepareDraftPrune, removedOwnerId } from "./uiDraftLifetime.js";
import {
  BACKGROUND_COOLDOWN_MS,
  COMMIT_PATCH_MAX_BYTES,
  LATEST_COMMITS,
  LATEST_THREAD_ITEMS,
  PATCH_RECORD_KIND,
  UNPUSHED_COMMITS_MAX,
  WORKING_DIFF_MAX_BYTES,
} from "./cacheThresholds.js";

export { threadWindow };

const SYNC_LOCK = "build.cacheSync";

/** How long this tab queues for the sync lock before doing the job anyway.
 *
 *  A phone freezes a backgrounded tab where it stands, and a frozen tab holding
 *  this lock hands it back to nobody: waiting on it for ever is a tab that
 *  never reads a thing. So the wait is bounded, and past it this tab syncs too.
 *  Two tabs syncing costs a duplicate read of each shape — what two open tabs
 *  always cost — and a tab that never syncs costs the reader the whole app. */
export const LOCK_WAIT_MS = 4000;

/** How long a pass waits for the bridge to say which API major it speaks.
 *
 *  A greeting settles when the bridge answers, when the session dies, or when a
 *  newer session arms its own — but a session whose transport is up and whose
 *  bridge never answers settles none of those, and a pass awaiting it would
 *  hold this device's turn for the life of the tab. Past the wait the pass
 *  stands down; the greeting landing announces the device, which asks again. */
export const GREETING_WAIT_MS = 15000;
const RESTORE_DRAIN_MS = 1000;
const FILE_RECOVERY_FAILURES = 2;
const PATCH_WARMING_SKIP_KIND = "patch-over-cap";

// The thresholds this layer is written against live in core/cacheThresholds.js
// — a module that imports nothing, so the surfaces can read the same bounds
// without importing this one. Re-exported here because this is where a reader
// looking for them expects them.
export {
  BACKGROUND_COOLDOWN_MS,
  COMMIT_PATCH_MAX_BYTES,
  LATEST_COMMITS,
  LATEST_THREAD_ITEMS,
  PATCH_RECORD_KIND,
  UNPUSHED_COMMITS_MAX,
} from "./cacheThresholds.js";

// ─── What this module holds ──────────────────────────────────────────────────

let holdingLock = false;
let scopedWriterEligible = false;
let releaseLock = null;
let lockWait = null; // the bounded queue for the lock, while it is running
let stopReturnWatch = null;
let stopDeviceWatch = null;
let stopLandingWatch = null;
let stopThreadWatch = null;
let stopVisibleReadWatch = null;
let stopCacheWatch = null;
// Counts the times the sync layer stood down. Every read and push applier
// belongs to the one it started under, and stops writing when that ends —
// including across a restart on the same device and session, which would
// otherwise hand work that predates it a fresh set of fences.
let lifetime = 0;
const syncedSessions = new Map(); // deviceId → the session its last pass ran on
// Invalidate even queued warm-ups when a new pass starts, including a
// short pass that finishes before their replies return.
const warmWindows = new WeakMap();
const passes = new Map(); // deviceId → the pass running on it, so triggers never stack
const liveChatOwners = new Map();
const liveChatClosures = new WeakMap();
const connectionPassRequests = new Map();
const connectionSyncListeners = new Set();
const connectionPeriods = new Map();
let connectionSyncActive = false;

/** Only connection status may render this signal; all other views use cache. */
export function subscribeConnectionSync(listener) {
  connectionSyncListeners.add(listener);
  listener(connectionSyncActive);
  return () => connectionSyncListeners.delete(listener);
}

function setConnectionSync(active) {
  if (connectionSyncActive === active) return;
  connectionSyncActive = active;
  syncDiagnostics.ring(active);
  for (const listener of connectionSyncListeners) listener(active);
}

/** Each caller releases only its own request, even across stop/reconnect. */
async function requestConnectionPass(deviceId, run) {
  let requests = connectionPassRequests.get(deviceId);
  if (!requests) connectionPassRequests.set(deviceId, requests = new Set());
  const context = contextFor(deviceId), session = context?.session, startedIn = lifetime;
  // A pending successor owns the ring until its pass takes over, or this
  // exact context/session/lifetime is abandoned. Restore may replace its scope.
  const request = { active: () => holdingLock && startedIn === lifetime
    && contextFor(deviceId) === context && context?.session === session };
  requests.add(request);
  try { return await run(); }
  finally {
    if (connectionPassRequests.get(deviceId) === requests) {
      requests.delete(request);
      if (!requests.size) connectionPassRequests.delete(deviceId);
    }
    updateConnectionSync();
  }
}

const connectedForSync = (context) => context.active() && !isRestoringInPlace(context);
const connectionRequested = (deviceId) => [...(connectionPassRequests.get(deviceId) || [])].some((request) => request.active());

function connectionDeviceBusy(context) {
  if (!connectedForSync(context)) return false;
  const { deviceId } = context;
  if (connectionRequested(deviceId)) return true;
  return connectionPeriods.get(deviceId)?.active() || false;
}

/** Each device drains a finite cut after its last chained connection pass. */
function finishConnectionPass(deviceId, turn) {
  const period = turn.connection;
  if (!period || connectionPeriods.get(deviceId) !== period) return;
  const queues = pushQueues.get(deviceId);
  const work = [...Object.values(pushWorkInFlight(deviceId)), ...Object.values(threadCatchupsInFlight(deviceId))];
  const captured = work.reduce((sum, count) => sum + count, 0);
  syncDiagnostics.snapshot(turn.diagnostic, "capture", { ...diagnosticQueueCounts(deviceId), captured });
  if (!queues?.active() || !work.some(Boolean)) {
    syncDiagnostics.snapshot(turn.diagnostic, "drain", { ...diagnosticQueueCounts(deviceId), captured, drained: captured });
    connectionPeriods.delete(deviceId);
    return;
  }
  void Promise.all([queues.body.capture(), queues.background.capture(), queues.catchups.capture()]).then(() => {
    if (connectionPeriods.get(deviceId) === period) {
      syncDiagnostics.snapshot(turn.diagnostic, "drain", { ...diagnosticQueueCounts(deviceId), captured, drained: captured });
      connectionPeriods.delete(deviceId);
    }
    updateConnectionSync();
  });
}

/** Queue aggregates have no device labels in the exported timing record. */
function diagnosticQueueCounts(deviceId) {
  const body = pushWorkInFlight(deviceId);
  const catchups = threadCatchupsInFlight(deviceId);
  return { bodyRunning: body.running, bodyPending: body.pending,
    backgroundRunning: body.backgroundRunning, backgroundPending: body.backgroundPending,
    catchupRunning: catchups.running, catchupPending: catchups.pending };
}

function diagnosticDevices() {
  syncDiagnostics.deviceState(liveContexts().map((context) => ({
    syncing: connectionDeviceBusy(context), pass: passes.has(context.deviceId), ...diagnosticQueueCounts(context.deviceId),
  })));
}

/** Only a connect starts a period; later queue work cannot prolong its cut. */
function updateConnectionSync() {
  diagnosticDevices();
  if (connectionSyncActive && !liveContexts().some(connectionDeviceBusy)) setConnectionSync(false);
}
const projectTerminalSubscriptions = new Map();
const subscriptions = new Map(); // deviceId → its three watchers
const restoredScopes = new Map(); // deviceId → fresh read identity for an ICE-restored session
const fileReads = new Map(); // file address → the newest reader allowed to write its body
const fileRecoveries = new Map(); // deviceId → per-file recovery on this session and request scope
const diffRecoveries = new Map(); // deviceId → the session/path whose held diffs were validated
const backgroundStreams = createBackgroundStreams();

/** A subscription hears rather than polls: there is nothing behind it to run. */
const NOTHING = () => {};

/** What this layer needs of a device's context, captured once per pass.
 *
 *  A pass is over the moment its own session is not the device's any more:
 *  `superseded` is how a newer session's pass tells this one to stop, and it
 *  rides `active()` so every step that already asks "is this still worth
 *  doing" asks this too. */
const requestScopeOf = (context) => {
  const restored = restoredScopes.get(context.deviceId);
  if (restored?.session === context.session) return restored.scope;
  if (restored) restoredScopes.delete(context.deviceId);
  return context.cacheScope;
};

const syncContext = (context, turn = null) => {
  if (!context) return null;
  const session = context.session;
  const requestScope = requestScopeOf(context);
  const startedIn = lifetime;
  // Queue ownership follows the path, independent of pass or per-record fences.
  const ownerActive = () => context.active() && context.session === session && startedIn === lifetime
    && requestScopeOf(context) === requestScope;
  return {
    deviceId: context.deviceId,
    call: context.rpc,
    adapter: context.adapter,
    session,
    requestScope,
    syncTurn: turn,
    backgroundStreams: backgroundStreams.forContext({ deviceId: context.deviceId, session, requestScope, lifetime: startedIn }),
    ownerActive,
    active: () => ownerActive() && !turn?.superseded,
  };
};

const addressOf = (context, entityId, kind, sub = "") => ({ deviceId: context.deviceId, entityId, kind, sub });

const heldValue = async (context, entityId, kind, sub = "") =>
  (await readCached(addressOf(context, entityId, kind, sub)))?.value;

/** Pushes and pass readers follow the active planner for their captured
 * device/session/path/lifetime. Queue identity excludes replacement owners. */
const foregroundPlanner = (context) => {
  const turn = passes.get(context.deviceId);
  return turn?.context?.backgroundStreams === context.backgroundStreams && turn.context.active() ? turn.phases : null;
};

// A push can own the serialized task walk that a foreground job joins. It
// follows foreground priority, but must not wait on that job's pass barrier.
function beforeBackgroundRead(context, scope) {
  if (!lazyViewReadsEnabled(context.deviceId)) return context.syncTurn?.phases?.beforeBackgroundRead(scope);
  return afterVisibleReads(context, scope);
}

async function afterVisibleReads(context, scope) {
  const ready = await visibleReadsSettled(context.adapter);
  const planned = await context.syncTurn?.phases?.beforeBackgroundRead(scope);
  return () => ready() && planned?.() !== false;
}

/** Recheck the record's visibility at admission and dispatch. All RPCs needed
 * to finish that record inherit its scope, including a thread's repairs. */
const callWhileActive = (context, method, params, envelope, scope = context.readScope, options) => context.backgroundStreams.read({
  active: context.active,
  priority: () => threadReadIsVisible(context, scope) ? {}
    : foregroundPlanner(context)?.priorityForRead(scope, envelope) || envelope,
  before: () => beforeBackgroundRead(context, scope),
  load: (priority) => {
    const group = syncReadGroup(method);
    if (group && context.syncTurn) {
      context.syncTurn.observed.add(group);
      observedReadGroups.get(context.deviceId)?.add(group);
    }
    return context.call(method, params, options ? { ...priority, ...options } : priority);
  },
});

/** A mounted conversation keeps foreground admission between sync passes too. */
function threadReadIsVisible(context, scope) {
  const visible = visibleSyncThread(context.deviceId);
  return scope?.kind === THREAD_RECORD_KIND && scope.entityId === visible?.entityId
    && (scope.sub === visible.conversationId || scope.sub === visible.agentId);
}

function wakeThreadReads() {
  for (const deviceId of subscriptions.keys()) followVisibleThread(deviceId);
  if (holdingLock) for (const { deviceId } of liveContexts()) followLiveChat(deviceId);
  for (const queues of pushQueues.values()) queues.scope.wake();
  for (const pass of passes.values()) {
    pass.visibleChat?.follow();
    void pass.foreground?.();
  }
}

/** One read, written through by the caller. A failure is a cold record: the
 *  machine is offline, the checkout moved under the read, or this bridge does
 *  not serve the verb. The next trigger or push asks again. */
async function ask(context, method, params, priority, scope) {
  try {
    return await callWhileActive(context, method, params, requestPriorityFields(priority), scope);
  } catch {
    return null;
  }
}

/** A whole shape read off the wire, written where it belongs unless a push
 *  wrote that record after the read was asked: the push is the newer word
 *  (core/pushFence.js). Answers what was read, written or not. */
async function readWhole(context, address, request, shape = (answer) => answer) {
  const fence = pushFence();
  const answer = await ask(context, request.method, request.params, request.priority, address);
  if (!answer || answer.unchanged || !context.active()) return answer;
  await mergeCachedAtomically(address, () =>
    context.active() && !pushedSince(address, fence) ? shape(answer) : null);
  return answer;
}

/** The git scope a feed row's checkout answers under — the same derivation the
 *  branch surface makes, minus the project's own directory: a row that names
 *  neither a run nor a worktree holds no checkout, so it never reaches here. */
function gitScopeOf(row) {
  if (!row || row.kind === "task") return null;
  if (row.run_id) return { run_id: row.run_id };
  if (row.project_id && row.worktree_id) return { project_id: row.project_id, worktree_id: row.worktree_id };
  return null;
}

/** The scope this row's terminals are listed under. A task's agent runs in
 *  the project's own checkout, which the project alone names, so this reaches
 *  further than the git scope does. */
function terminalScopeOf(row) {
  if (!row) return null;
  if (row.workspace_id) return { workspace_id: row.workspace_id };
  return gitScopeOf(row) || (row.project_id ? { project_id: row.project_id } : null);
}

/** Every directory a changed path sits under, deepest last: `src/app/x.js`
 *  stales the listings of `src` and `src/app`. */
function dirsOf(paths) {
  const dirs = new Set();
  for (const path of paths || []) {
    const parts = String(path).split("/").slice(0, -1);
    for (let depth = 1; depth <= parts.length; depth++) dirs.add(parts.slice(0, depth).join("/"));
  }
  return [...dirs];
}

// ─── The ordered sync ────────────────────────────────────────────────────────

/**
 * One device's whole pass: the three subscriptions, then the lists, then every
 * workspace worth reading in the order the reader will want them, then the
 * lifetime rules.
 *
 * Re-entrant by device: reads still ahead cover a request in this pass.
 * Already-observed records share one scoped successor; explicit mutations
 * retain a full successor once reads have begun.
 *
 * Answers whether the pass got all the way through — what the caller needs to
 * know to decide whether this session has been read at all.
 */
export async function syncDevice(deviceId, reason = "mutation") {
  if (!holdingLock) return false;
  if (reason === "read-state") return repairDeviceReadState(deviceId);
  const session = sessionOf(deviceId);
  const startedIn = lifetime;
  const running = passes.get(deviceId);
  if (running) {
    // Join reads still ahead, or wait for the successor that repairs the
    // records this request could have changed after they were observed.
    if (running.session === session) {
      return joinRunningPass(deviceId, running, reason);
    }
    // A newer session, though, is a different machine's answer — possibly a
    // different bridge — and the pass out is reading a session that has gone.
    // It is stood down and waited out rather than this ask being dropped: a
    // dropped ask is a device that is never read again, because nothing but
    // another announcement would ever ask, and the announcement that would
    // have is the one being dropped.
    running.superseded = true;
    const resume = () => resumeSupersededPass(deviceId, running, session, startedIn);
    // A direct sync can succeed a connection pass without a session watcher
    // supplying another request. Keep its ownership across the awaited gap.
    if (connectionPeriods.has(deviceId) || connectionRequested(deviceId)) {
      return requestConnectionPass(deviceId, resume);
    }
    return resume();
  }
  return startRequestedPass(deviceId, reason);
}

function repairDeviceReadState(deviceId) {
  const context = syncContext(contextFor(deviceId));
  if (!context) return false;
  const session = sessionOf(deviceId);
  const running = passes.get(deviceId);
  const covered = running?.session === session && !running.superseded
    && readsGroup(running, "rosters") && !running.observed.has("rosters");
  return refreshReadState({ ...context, session, repairOwners: !covered, capabilities: () => bridgeCapabilities(deviceId) });
}

function joinRunningPass(deviceId, running, reason) {
  syncDiagnostics.successor(running.diagnostic, reason);
  const gaps = new Set([...(observedReadGroups.get(deviceId) || [])].filter((group) =>
    running.observed.has(group) || !readsGroup(running, group)));
  const queued = queueSuccessor(running, requiredSuccessorGroups(gaps, reason, Boolean(running.groups)));
  return queued ? running.done.then(() => running.next ?? false) : running.done;
}

function startRequestedPass(deviceId, reason) {
  if (reason === "visibility") return startPass(deviceId, null, null, reason);
  if (readingSessions.get(deviceId) !== sessionOf(deviceId)) return startPass(deviceId);
  const observed = observedReadGroups.get(deviceId);
  const groups = reason.startsWith("subscription-")
    ? requiredSuccessorGroups(observed || new Set(), reason) : null;
  if (groups?.size === 0) return true;
  return startPass(deviceId, null, groups);
}

async function resumeSupersededPass(deviceId, running, session, startedIn) {
  await running.done;
  if (!holdingLock || startedIn !== lifetime || sessionOf(deviceId) !== session) return false;
  if (passes.has(deviceId)) return false; // another ask owns this turn
  return startPass(deviceId);
}

/** A recovered path can re-greet the bridge without replacing its session.
 * Its earlier pass may have read the old process, so stand it down and give
 * its writes a bounded chance to drain before reading the recovered bridge.
 * Ordinary device-state changes are covered by the per-session pass. */
export async function syncRestoredDevice(deviceId, session) {
  if (!holdingLock || sessionOf(deviceId) !== session) return false;
  return requestConnectionPass(deviceId, () => restoreDevice(deviceId, session));
}

async function restoreDevice(deviceId, session) {
  const startedIn = lifetime;
  // A carried session has the same caller and cache scope as before its ICE
  // restart. The bridge behind it may be new, so reads from the old path may
  // neither answer nor be shared with this path's baseline.
  restoredScopes.set(deviceId, { session, scope: {} });
  observedReadGroups.delete(deviceId);
  const previous = passes.get(deviceId);
  if (previous) {
    previous.superseded = true;
    let timeout;
    try {
      await Promise.race([
        previous.done,
        new Promise((resolve) => { timeout = setTimeout(resolve, RESTORE_DRAIN_MS); }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
    // A read sent before the restart may never answer. Its captured turn is
    // already fenced off, so it must not hold the restored bridge's first pass.
    if (passes.get(deviceId) === previous) passes.delete(deviceId);
  }
  if (!holdingLock || startedIn !== lifetime || sessionOf(deviceId) !== session) return false;
  return syncDevice(deviceId);
}

/** The pass running on a device right now, as the promise it settles with
 *  (true when it got all the way through), or null when none is out. Read-only:
 *  waiting on it starts nothing and holds nothing up. */
export function passInFlight(deviceId) {
  return passes.get(deviceId)?.done ?? null;
}

/** The session this device is on right now, which is what a pass belongs to. */
const sessionOf = (deviceId) => contextFor(deviceId)?.session ?? null;

/** Run one pass and hold it where the next ask can find it. The promise never
 *  rejects: a pass that threw is a pass that did not finish, and the caller's
 *  question is only ever whether it got all the way through. */
function startPass(deviceId, connection = null, groups = null, reason) {
  const turn = { groups, observed: new Set(), successorGroups: undefined, connection, session: sessionOf(deviceId), superseded: false, reading: false, again: false, next: null, done: null };
  warmWindows.delete(turn.session);
  turn.done = (async () => {
    try {
      return await orderedSync(deviceId, turn, reason);
    } catch {
      return false;
    } finally {
      turn.finishDiagnosticStage?.();
      syncDiagnostics.passEnd(turn.diagnostic);
      finishPass(deviceId, turn);
    }
  })();
  passes.set(deviceId, turn);
  if (!groups || readingSessions.get(deviceId) !== turn.session) observedReadGroups.set(deviceId, new Set());
  if (connectionRequested(deviceId) && liveContexts().some((context) => context.deviceId === deviceId && connectedForSync(context))) {
    turn.connection = { active: syncContext(contextFor(deviceId)).ownerActive };
    connectionPeriods.set(deviceId, turn.connection);
    setConnectionSync(true);
    connectionPassRequests.delete(deviceId); // the period now owns the ring
  }
  turn.diagnostic = turn.connection ? syncDiagnostics.passStart() : null;
  diagnosticStage(turn, "greeting");
  diagnosticDevices();
  return turn.done;
}

/** Only the owning turn can hand off to its follow-up. A stopped lifetime or
 *  a superseded session leaves its queued callers with false, never new work. */
function finishPass(deviceId, turn) {
  if (passes.get(deviceId) !== turn) return;
  passes.delete(deviceId);
  if (turn.again && !turn.superseded && holdingLock && sessionOf(deviceId) === turn.session) {
    turn.next = startPass(deviceId, turn.connection, turn.successorGroups);
  } else finishConnectionPass(deviceId, turn);
  updateConnectionSync();
}

function diagnosticStage(turn, name) {
  turn.finishDiagnosticStage?.();
  turn.finishDiagnosticStage = syncDiagnostics.stageStart(turn.diagnostic, name);
}

async function prepareReads(context, turn, reason) {
  const { deviceId } = context;
  diagnosticStage(turn, "subscriptions");
  followLiveChat(deviceId);
  const early = lazyViewReadsEnabled(deviceId) && (turn.connection || reason === "visibility");
  if (early) {
    turn.visibleChat = startVisibleChat(context);
    turn.scopedRecovery = trackVisibleRead(context.adapter, recoverScopes(deviceId, reason).catch(() => []));
  }
  await subscribeDevice(context);
  if (!context.active()) return;
  diagnosticStage(turn, "held");
  await heldBeforeReading(context);
  if (!context.active()) return;
  turn.scopedRecovery ||= recoverScopes(deviceId, reason);
  if (deviceScopedSyncOwns(deviceId)) await turn.scopedRecovery;
  if (early) await visibleReadsSettled(context.adapter);
}

async function orderedSync(deviceId, turn, reason) {
  const context = await greetedContext(deviceId, turn);
  if (!context) return false;
  await prepareReads(context, turn, reason);
  if (!context.active()) return false;
  const scopedRecovery = turn.scopedRecovery;
  const readers = turn.visibleChat?.readers || workspaceReaders;
  const recovery = fileRecoveryFor(context, turn.session);
  const recoveryRevision = recovery.revision;
  context.fileRecovery = recovery;
  context.recoverFiles = !recovery.complete;
  const diffRecovery = diffRecoveryFor(context, turn.session);
  context.recoverWorkingDiff = !diffRecovery.complete;
  readingSessions.set(deviceId, turn.session);
  turn.reading = true;
  const passStartedAt = Date.now();
  const fence = pushFence();
  diagnosticStage(turn, "lists");
  const { lists, beforeLists } = await passLists(context, turn, fence);
  if (!lists || !context.active()) return false;
  const view = { ...lists.view, projects: await projectsWithAgentRosters(context.deviceId, lists.view.projects) };
  diagnosticStage(turn, "selection");
  const pass = await workspacesToRead(context, view);
  const discovery = syncDiscovery(beforeLists?.view, view);
  const phases = createSyncPhases({
    context, pass, view, route: () => App.route, readGroups: turn.groups, discovery,
    lazyReads: () => lazyViewReadsEnabled(deviceId),
    stage: (name) => diagnosticStage(turn, name),
    projectRosterReads: projectRosterReads(context, view, pass, discovery),
    sourceTerminalReads: lists.sourceTerminalReads,
    entityContext: (id) => whileOnBoard(context, id, fence),
    readers,
    tasks: createTaskPhases(context, { ask, scopedRecovery, readReviews: (context, projectId) => readReviews(context, projectId),
      serialize: (projectId, operation) => serializeTasks(context, projectId, operation) }),
  });
  turn.context = context;
  turn.phases = phases;
  turn.foreground = phases.foreground;
  const filesRecovered = await phases.run();
  await scopedRecovery;
  // Detached ownership cleanup uses the same cache/session fences, without
  // keeping the completed pass's foreground planner alive.
  turn.phases = null;
  turn.foreground = null;
  return finishOrderedSync({ context, turn, view, lists, passStartedAt, fence,
    recovery, recoveryRevision, diffRecovery, filesRecovered });
}

async function passLists(context, turn, fence) {
  const beforeLists = turn.groups ? await heldSyncLists(context, { discovery: true }) : null;
  return { beforeLists, lists: readsGroup(turn, "lists") ? await readLists(context, fence) : beforeLists };
}

async function finishOrderedSync({ context, turn, view, lists, passStartedAt, fence,
  recovery, recoveryRevision, diffRecovery, filesRecovered }) {
  const { deviceId } = context;
  diagnosticStage(turn, "cleanup");
  if (readsGroup(turn, "lists") && !deviceScopedSyncOwns(deviceId)) {
    await evictRowsThatAreOver(context, view, fence);
    await dropWhatTheBoardStoppedNaming(context, view, passStartedAt, fence);
  }
  if (!context.active()) return false;
  completePassRecovery(context, turn, recovery, recoveryRevision, diffRecovery, filesRecovered);
  diagnosticStage(turn, "route");
  await refollowRoute(deviceId);
  // Detached draft pruning retains the same ownership/session fences.
  if (readsGroup(turn, "lists") && !deviceScopedSyncOwns(deviceId)) void pruneReadDrafts(context, lists.before, lists.ownership).catch(() => {});
  return true;
}

function completePassRecovery(context, turn, recovery, revision, diffRecovery, filesRecovered) {
  if (!readsGroup(turn, "checkout")) return;
  if (filesRecovered && fileRecoveries.get(context.deviceId) === recovery && recovery.revision === revision) recovery.complete = true;
  diffRecovery.complete = true;
}

/** Recovery belongs to a sync lifetime, session and restored path. Ordinary
 *  passes share its completed token; a failed pass cannot complete it. */
function fileRecoveryFor(context, session) {
  let recovery = fileRecoveries.get(context.deviceId);
  if (recovery?.session !== session || recovery?.requestScope !== context.requestScope) {
    recovery = { session, requestScope: context.requestScope, complete: false, revision: 0, files: new Map() };
    fileRecoveries.set(context.deviceId, recovery);
  }
  return recovery;
}

/** File push debt can reopen independently; it must not turn an ordinary
 * pass into another validation of every held working diff. */
function diffRecoveryFor(context, session) {
  let recovery = diffRecoveries.get(context.deviceId);
  if (recovery?.session !== session || recovery?.requestScope !== context.requestScope) {
    recovery = { session, requestScope: context.requestScope, complete: false };
    diffRecoveries.set(context.deviceId, recovery);
  }
  return recovery;
}

/** This device, once its bridge has said what it speaks. A bridge says which
 *  API major it answers in in its greeting, and until that has settled,
 *  asking it anything is asking for an answer in a shape this tab may not be
 *  able to read. Null where a reconnect landed under the wait. */
async function greetedContext(deviceId, turn) {
  const greeting = contextFor(deviceId)?.greeted;
  if (!(await settledWithin(greeting, GREETING_WAIT_MS))) return null;
  if (greeting !== contextFor(deviceId)?.greeted) return null;
  const context = syncContext(contextFor(deviceId), turn);
  return context?.active() ? context : null;
}

/** Whether this promise settled inside the wait — however it settled. False is
 *  "it is still out there", and the caller stands down rather than holding a
 *  turn nothing will ever end. */
function settledWithin(promise, waitMs) {
  if (!promise) return Promise.resolve(true);
  let timer = null;
  const settled = Promise.resolve(promise).then(() => true, () => true);
  return Promise.race([
    settled,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), waitMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** The context for one entity's records, stood down as well once eviction or a push takes
 *  the entity off the board after the fence: a read already out when it went
 *  writes nothing back under it, and nothing after that read is asked. Every
 *  write here is behind `active()`, which is what makes this reach them all. */
const whileOnBoard = (context, entityId, fence) => ({
  ...context,
  active: () => context.active() && !removedSince(addressOf(context, entityId, "row"), fence)
    && !entityDataInvalidatedSince(addressOf(context, entityId, "row"), fence),
});

function syncDiscovery(before, after) {
  const discovery = emptySyncDiscovery();
  if (!before) return discovery;
  discoverSyncOwnership(discovery, before, after,
    [...(before.runs || []), ...projectRosterRows(before)], [...(after.runs || []), ...projectRosterRows(after)]);
  const knownDirectories = new Set(projectTerminalScopes(before.projects).map(directoryCacheId));
  for (const scope of projectTerminalScopes(after.projects)) {
    const id = directoryCacheId(scope);
    if (!knownDirectories.has(id)) discovery.checkout.add(id);
  }
  return discovery;
}

/** Scoped repairs reuse authoritative ownership records; they never turn a
 * missing cached list into an authoritative empty remote response. */
async function heldSyncLists(context, { discovery = false } = {}) {
  const [feed, projects, workspaces] = (await readCachedMany(["feed", "projects", "workspaces"]
    .map((kind) => addressOf(context, "", kind)))).map((record) => record?.value);
  if (!feed || !projects) return null;
  // Only the pre-pass snapshot needs its own roster projection. The planner
  // hydrates the current view once, after all runtime observations land.
  const rows = discovery ? await projectsWithAgentRosters(context.deviceId, projects) : projects;
  return { view: { ...feed, projects: rows, workspaces: workspaces || [] },
    sourceTerminalReads: await projectTerminalReads(context) };
}

/** Step 1: the three lists, written as they land so the inbox paints before
 *  any workspace has been read. A device whose bridge does not serve
 *  workspaces still has a board. */
async function readLists(context, fence) {
  if (deviceScopedSyncOwns(context.deviceId)) {
    await readDeviceRuntimeBoard(context);
    return await heldSyncLists(context) || {
      view: liveFeedSnapshot({}, {}, {}, context.deviceId), sourceTerminalReads: await projectTerminalReads(context),
    };
  }
  const owner = context;
  context = { ...owner, active: () => owner.active() && !deviceScopedSyncOwns(owner.deviceId) };
  const observations = await Promise.all(["projects", "workspaces"].map((kind) =>
    sessionListObservation(addressOf(context, "", kind), kind)));
  const reading = { ...context, sessionListObservations: Object.fromEntries(["projects", "workspaces"].map((kind, index) => [kind, observations[index]])) };
  const lists = await readSyncLists(reading, { ask,
    landBoard: async (board) => {
      await writeUsageLimits(context.deviceId, board.usage_limits);
      const view = liveFeedSnapshot(board, { projects: [] }, { workspaces: [] }, context.deviceId);
      delete view.projects;
      delete view.workspaces;
      await writeLists(reading, view, fence);
    },
    landList: (kind, rows, before, admission) => kind === "environments"
      ? writeEnvironmentList(reading, rows, admission) : landOwnershipList(reading, kind, rows, before, fence),
  });
  if (lists) {
    await refreshWorkspaceSummaries(reading, lists.view, fence);
    lists.sourceTerminalReads = await projectTerminalReads(context);
  }
  return lists;
}

// board.list still owns process-local lifecycle rows and legacy body lookups;
// device recovery owns items, directories, rosters and pooled session facts.
async function readDeviceRuntimeBoard(context, priority = "foreground") {
  const fence = pushFence();
  const board = readRuntimeBoard(context, priority, fence);
  await Promise.all([
    board,
    priority === "foreground" && recoverScopedWorkers(context, board),
    readSyncEnvironments(context, { ask, priority, landList: (_kind, rows, _before, admission) => writeEnvironmentList(context, rows, admission) }),
  ]);
}

async function readRuntimeBoard(context, priority, fence) {
  const board = await ask(context, "board.list", {}, priority, addressOf(context, "", "feed"));
  // A new task, dashboard or chat may have opened during the request.
  if (context.syncTurn) await visibleReadsSettled(context.adapter);
  if (!board || !context.active()) return;
  await writeUsageLimits(context.deviceId, board.usage_limits);
  await enrichDeviceRuntimeBoard(context.deviceId, { pending: [], external_worktrees: [], plans: [], runs: [], ...board },
    () => context.active() && deviceScopedSyncOwns(context.deviceId), { fence });
  return true;
}

// No environment journal projection exists yet. Both sync paths share this
// independent admission order rather than session-list semantics.
const environmentListActive = (context) => context.active() && bridgeCapabilities(context.deviceId).environments?.list === true;

async function writeEnvironmentList(context, rows, admission) {
  if (context.syncTurn) await visibleReadsSettled(context.adapter);
  return writeCachedEnvironments(context.deviceId, rows, admission, () => environmentListActive(context));
}

async function landOwnershipList(context, kind, rows, before, fence) {
  const stamp = kind === "projects" ? stampProject : stampWorkspace;
  const incoming = rows.map((row) => stamp(row, context.deviceId));
  const reading = { ...context, active: () => context.active() && !pushedSince(addressOf(context, "", kind), fence) };
  if (!reading.active()) return;
  await writeSessionList(reading, kind, incoming, before);
}

const scopedWorkersActive = (context) => context.active() && deviceScopedSyncOwns(context.deviceId)
  && bridgeCapabilities(context.deviceId).agents?.projectWorkers;

async function scopedWorkerRosters(context, projects) {
  const owners = projects || await heldValue(context, "", "projects") || [];
  const ids = owners.map((project) => project.entity_id || project.run_id).filter(Boolean);
  const records = await readCachedMany(ids.map((id) => projectAgentsAddress(context.deviceId, id)));
  const rosters = new Map();
  records.forEach((record, index) => {
    const held = record?.value;
    if (held?.agents?.some((agent) => agent.id !== held.pinned_agent_id)) rosters.set(ids[index], held);
  });
  return rosters;
}

function requestScopedRoster(context, entityId, held) {
  const params = projectAgentListParams(entityId, bridgeCapabilities(context.deviceId));
  return { held, params, fence: pushFence(),
    reply: ask(context, "agent.list", params, "background", projectAgentsAddress(context.deviceId, entityId)) };
}

// A complete reply treats absent workers as stopped. It must describe the
// same membership and thread generations, including at transaction time.
const rosterIdentity = (held) => JSON.stringify([held?.pinned_agent_id,
  held?.agents?.map((agent) => [agent.id, agent.thread_id, agent.thread_generation_revision])]);

async function refreshScopedProjectRuntime(context, entityId, held, { early, repair = false } = {}) {
  if (!scopedWorkersActive(context)) return;
  const identity = rosterIdentity(held);
  const request = early && rosterIdentity(early.held) === identity ? early : requestScopedRoster(context, entityId, held);
  const roster = await request.reply;
  if (context.syncTurn) await visibleReadsSettled(context.adapter);
  if (!validProjectRoster(roster, entityId)) return;
  await enrichDeviceRuntimeState(context.deviceId, entityId, projectRosterObservation(roster, request.params),
    (now) => scopedWorkersActive(context) && rosterIdentity(now) === identity,
    { fence: request.fence, complete: true, markPush: repair });
}

// The board only sees a project's pin. Use the two shared background slots
// while it loads, but publish complete digests after it. Recheck ownership
// then so removed projects disappear and newly discovered workers are read.
async function recoverScopedWorkers(context, board) {
  if (!scopedWorkersActive(context)) return;
  let open = true;
  const reading = { ...context, active: () => open && scopedWorkersActive(context) };
  try {
    const candidates = await scopedWorkerRosters(reading);
    const early = new Map([...candidates].map(([id, held]) => [id, requestScopedRoster(reading, id, held)]));
    if (!await board || !reading.active()) return;
    const current = await scopedWorkerRosters(reading);
    await Promise.all([...current].map(([id, held]) => refreshScopedProjectRuntime(reading, id, held, { early: early.get(id) })));
  } finally {
    open = false;
  }
}

/** Complete rosters have their own cache; board summaries remain pinned-only. */
async function refreshProjectAgents(context, projects, entityId = null, afterWrite = async () => {}) {
  const capabilities = bridgeCapabilities(context.deviceId);
  if (!capabilities.agents?.projectWorkers) return;
  const owners = projects || await heldValue(context, "", "projects") || [];
  const targeted = owners.filter((project) => !entityId || (project.entity_id || project.run_id) === entityId);
  if (deviceScopedSyncOwns(context.deviceId)) {
    const rosters = await scopedWorkerRosters(context, targeted);
    // Thread-only pushes have no state body to fence older in-flight reads.
    // Mark their complete repair when it lands, including the pin it observes.
    await Promise.all([...rosters].map(([id, held]) => refreshScopedProjectRuntime(context, id, held, { repair: true })));
    return;
  }
  const owner = context;
  context = { ...owner, active: () => owner.active() && !deviceScopedSyncOwns(owner.deviceId) };
  await Promise.all(targeted
    .map((project) => syncProjectAgents({ deviceId: context.deviceId, background: true,
      entityId: project.entity_id || project.run_id, capabilities: () => bridgeCapabilities(context.deviceId),
      call: (method, params) => callWhileActive(context, method, params, requestPriorityFields("background"),
        addressOf(context, params.entity_id, "project-agents")), active: context.active,
      afterWrite: async (roster) => {
        await reconcileConversationGenerations(context, roster.entity_id, roster.agents);
        await writeSurfaces(context, roster.entity_id, roster.agents);
        if (context.active()) await afterWrite(roster);
      } }).catch(() => null)));
}

/** Roster jobs join the planner before sending. Their cache writes expand the
 * current pass, so workers discovered on boot receive histories in this pass. */
function projectRosterReads(context, view, pass, discovery) {
  if (!bridgeCapabilities(context.deviceId).agents?.projectWorkers || deviceScopedSyncOwns(context.deviceId)) return [];
  return view.projects.map((project, index) => ({
    entityId: project.entity_id || project.run_id,
    projectId: project.project_id || project.id,
    read: () => refreshProjectAgents(context, [project], project.entity_id || project.run_id, (roster) => {
      discoverRosterThreads(discovery, roster.entity_id, pass.rows.get(roster.entity_id)?.agents, roster.agents);
      updateRosterSelection(view, pass, index, roster);
      syncDiagnostics.selected(context.syncTurn?.diagnostic, pass.selection);
    }),
  })).filter(({ entityId }) => entityId);
}

async function refreshWorkspaceSummaries(context, view, fence) {
  const address = addressOf(context, "", "workspaces");
  const summaries = workspaceSummaries(view.workspaces);
  await mergeCachedAtomically(address, (held) =>
    context.active() && !pushedSince(address, fence) && Array.isArray(held)
      ? held.map((row) => stampWorkspace(row, context.deviceId, summaries)) : null);
  const [projects, workspaces] = await Promise.all([heldValue(context, "", "projects"), heldValue(context, "", "workspaces")]);
  await updateCachedFeed(addressOf(context, "", "feed"), (held) =>
    context.active() && !pushedSince(addressOf(context, "", "workspaces"), fence)
      && !pushedSince(addressOf(context, "", "projects"), fence) ? { ...held, projects, workspaces } : null);
}

async function pruneReadDrafts(context, before, view) {
  const drafts = await prepareDraftPrune(context.deviceId, before);
  try {
    if (!drafts.hasObsoleteDrafts(view) || !context.active()) return;
    await confirmDraftPrune(context, drafts);
  } finally {
    drafts.dispose();
  }
}

const askOwnershipLists = (context) => Promise.all([
  ask(context, "board.list", {}, "background"),
  ask(context, "project.list", {}, "background"),
  ask(context, "workspace.list", {}, "background"),
]);

async function writeLists(context, view, fence) {
  if (!context.active()) return;
  // Inside the feed's own transaction, so a push landing while it waits is
  // still seen: the rows a push wrote since the fence are not this read's
  // observation, and their own records paint over the board's older copy.
  await writeConversationFeed(addressOf(context, "", "feed"), view, {
    mergePartial: true,
    active: context.active,
    rewriteRow: resetAliasesInRow,
    pruneView: (current) => withoutPushedRemovals(context, current, fence),
    supersededFeedRow: (row) => Boolean(entityIdOf(row) && pushedSince(addressOf(context, entityIdOf(row), "row"), fence)),
  });
  for (const row of view.items || []) {
    if (!context.active()) return;
    await writeListedRow(context, row, fence);
  }
}

/** One row as the board listed it — unless a push has written or removed it
 *  since the board was asked, which is the newer word. */
async function writeListedRow(context, row, fence) {
  const entityId = entityIdOf(row);
  if (!entityId || pushedSince(addressOf(context, entityId, "row"), fence)) return;
  const reading = { ...context, active: () => context.active() && !pushedSince(addressOf(context, entityId, "row"), fence) };
  if (!(await reconcileConversationGenerations(reading, entityId, row.agents))) return;
  await writeConversationRow(reading, entityId, row);
  await writeSurfaces(reading, entityId, row.agents);
}

const agentThreadAddress = (context, entityId, agent) =>
  addressOf(context, entityId, THREAD_RECORD_KIND, agent.conversation_id || agent.id);

const currentAgentGeneration = (thread, agent) => !agent.thread_id || thread?.thread_id === agent.thread_id;

/** A row and the generation it names must be admitted together: another tab
 * can clear the shared thread after reconciliation and before this write. */
function writeConversationRow(context, entityId, row) {
  const agents = (row.agents || []).filter((agent) => agent.thread_id);
  const addresses = [addressOf(context, entityId, "row"), ...agents.map((agent) => agentThreadAddress(context, entityId, agent))];
  return mergeCachedTogether(addresses, ([held, ...threads]) =>
    context.active() && agents.every((agent, index) => currentAgentGeneration(threads[index], agent))
      ? [preserveTaskReviewSummary(held, row), ...agents.map(() => null)] : null);
}

/** The snapshot without the entities a push said left after it was asked for:
 *  written back, the board's older word would put their rows on the rail
 *  again. */
function withoutPushedRemovals(context, view, fence) {
  const gone = new Set();
  for (const field of BOARD_COLLECTIONS) {
    for (const row of view[field] || []) {
      const entityId = entityIdOf(row);
      if (entityId && pushedSince(addressOf(context, entityId, "row"), fence)?.removed) gone.add(entityId);
    }
  }
  return gone.size ? withoutEntities(view, gone) : view;
}

/**
 * The surface snapshots an agent digest carries.
 *
 * A surface — an agent's goal, its checklist — is an observation the live
 * session makes, so the digest carries it only while that session is up. The
 * record is what the rail paints for a session that has since died, which is
 * why it is kept beside the row rather than read back off it, and why it is
 * written under the generation that observed it: a restarted process must not
 * inherit the last one's goal.
 *
 * Written only where the snapshot moved. The record's own write time is how
 * long a pill lingers after its session goes (core/agentSurfacesModel.js), and
 * a rewrite on every unchanged push would hold that grace open for ever.
 */
async function writeSurfaces(context, entityId, agents) {
  for (const agent of agents || []) {
    if (!context.active()) return;
    await writeAgentSurfaces(context, entityId, agent);
  }
}

/** What the digest observed, as a fingerprint — or null for an agent with no
 *  live session, which has observed nothing this record could be about.
 *
 *  A live session carrying no surfaces HAS observed something: that there is
 *  nothing to show. That is written down as such, so a reader coming back is
 *  not painted a snapshot the session has since let go of. */
const observedSurfaces = (agent) => {
  const generation = surfaceSessionGeneration(agent?.surface_session_generation);
  if (!generation) return null;
  const observed = agent.surfaces ?? null;
  return { generation, fingerprint: surfacesFingerprint(observed, generation), observed };
};

const heldSurfaces = (held) => surfacesFingerprint(held?.surfaces, surfaceSessionGeneration(held?.generation));

async function writeAgentSurfaces(context, entityId, agent) {
  const seen = observedSurfaces(agent);
  if (!seen?.fingerprint) return;
  const address = surfacesCacheAddress({ deviceId: context.deviceId, entityId, agentId: agent.id });
  const held = (await readCached(address))?.value;
  if (!context.active() || seen.fingerprint === heldSurfaces(held)) return;
  await mergeCachedTogether([agentThreadAddress(context, entityId, agent), address], ([thread, current]) =>
    context.active() && currentAgentGeneration(thread, agent) && seen.fingerprint !== heldSurfaces(current)
      ? [null, surfacesRecord(seen.observed, seen.generation)] : null);
}

/** The conversation each project holds, as `project.list` names it. A project
 *  nobody has talked to yet holds none, and names nothing here.
 *
 *  Active whatever the inbox says about the row underneath it: a project's
 *  conversation is not work that finishes — there is no branch behind it to
 *  merge and no row to clear — and the project page offers it the moment the
 *  reader opens the project. Letting it age into Recent would leave that page
 *  blank on the first sync of a new session, and blank until somebody spoke:
 *  a Recent row is only read where the cache already holds its data, which on
 *  a session that has never synced is nothing at all. */
const projectConversationIds = (view) =>
  (view.projects || []).map((project) => project.entity_id || project.run_id).filter(Boolean);

/** Every project this device lists, by the id the wire carries. What the
 *  tracker's records are addressed by: a task belongs to a project and never
 *  moves between projects, and a project is named by the machine it is on. */
const projectIds = (view) => (view.projects || []).map((project) => project.project_id || project.id).filter(Boolean);

/** One project's tasks, and its columns the first time. The columns change
 *  with the project rather than with a task, so they are asked for once and
 *  held; a bridge that refuses the verb leaves them empty and every board falls
 *  back to phase 1's five (core/trackerModel.js). A bridge that serves no
 *  tracker at all refuses both and writes nothing, which is a cold Tasks tab
 *  and never an error the reader sees. */
async function readTasksNow(context, projectId) {
  if (projectScopedSyncOwns(context.deviceId, projectId)) return;
  const owner = context;
  context = { ...owner, active: () => owner.active() && !projectScopedSyncOwns(owner.deviceId, projectId) };
  if (pagesTasks(context.deviceId)) return readTaskPagesNow(context, projectId);
  const contentRead = await captureTaskContentRead(tasksAddress(context.deviceId, projectId), { revalidate: "full" });
  const answer = await ask(context, "tasks.list", { project_id: projectId }, "background", taskReadScope(context, projectId));
  if (!answer || !context.active()) return;
  const columns = await projectColumns(context, projectId);
  if (!context.active()) return;
  const observed = (answer.tasks || []).map((task) => observeTaskContent(task, { contentRead, coverage: "full" }));
  await Promise.all([
    writeTasksRecord(context.deviceId, projectId, tasksRecord(observed, columns, contentRead.readOrder), { accept: () => context.active(), contentRead }),
    writeListedUserSession(context.deviceId, answer, () => context.active(), () => deviceScopedSyncOwns(context.deviceId)),
  ]);
}

/** The columns the cache holds for a project, or the bridge's the first time. */
async function projectColumns(context, projectId) {
  const held = await readProjectColumns(context.deviceId, projectId);
  if (held) return held;
  return (await ask(context, "tasks.columns", { project_id: projectId }, "background", taskReadScope(context, projectId)))?.columns || [];
}

/** The same list, a page at a time from a bridge that pages it (#85): each
 *  page lands in the cache and is laid over the held list for the numbers it
 *  answers for, so the Tasks tab fills in page by page, and a row something
 *  newer wrote meanwhile keeps its place (core/trackerPages.js). */
async function readTaskPagesNow(context, projectId) {
  const deviceId = context.deviceId;
  let columns = null;
  await pullTaskPages({
    ask: (params) => ask(context, "tasks.list", params, "background", taskReadScope(context, projectId, params)),
    deviceId,
    projectId,
    params: { project_id: projectId },
    active: () => context.active(),
    fold: async (stretch, page) => {
      columns ||= await projectColumns(context, projectId);
      if (!context.active()) return false;
      const [folded] = await Promise.all([
        foldTasksPage(tasksAddress(deviceId, projectId), stretch, (held) => held?.columns?.length ? held.columns : columns),
        writeListedUserSession(deviceId, page, () => context.active(), () => deviceScopedSyncOwns(deviceId)),
      ]);
      return folded;
    },
  });
}

/** One project's list read at a time on a session (#119). A push heard while
 *  it is out is read once after it, under the newest context that asked. */
const latestTaskReads = new Map();
const taskReadQueue = createTaskReadQueue();
function serializeTasks(context, projectId, operation) {
  const key = JSON.stringify([context.deviceId, projectId]);
  return taskReadQueue(key, taskReadGeneration(context.deviceId), operation);
}
const taskReadGenerations = new Map();
function taskReadGeneration(deviceId) {
  const session = sessionOf(deviceId);
  const requestScope = restoredScopes.get(deviceId)?.session === session
    ? restoredScopes.get(deviceId).scope : null;
  const held = taskReadGenerations.get(deviceId);
  if (held?.session === session && held?.requestScope === requestScope) return held;
  const generation = { session, requestScope };
  taskReadGenerations.set(deviceId, generation);
  return generation;
}
const taskReads = trailingRead((key) => {
  const { context, projectId } = latestTaskReads.get(key);
  return serializeTasks(context, projectId, () => readTasksNow(context, projectId));
}, { generationOf: (key) => taskReadGeneration(latestTaskReads.get(key).context.deviceId) });

function readTasks(context, projectId) {
  const key = JSON.stringify([context.deviceId, projectId]);
  const generation = taskReadGeneration(context.deviceId);
  latestTaskReads.set(key, {
    context: { ...context, active: () => context.active() && taskReadGeneration(context.deviceId) === generation },
    projectId,
  });
  return taskReads(key);
}

/**
 * Step 2: which workspaces this pass reads, and in what order.
 *
 * The active set is the inbox's own partition and every project's own
 * conversation, plus the Recent rows that still hold data — and a Recent row
 * is aged out before it is asked that question, so "still holds data" means
 * "was written to inside the TTL", which is the rule. The routed workspace
 * leads, whatever the inbox order says.
 */
function workspaceRows(view, items) {
  const rows = new Map();
  // `items` is the inbox, so it omits a run after every agent on it is
  // unwatched. The routed workspace still owns that run and its thread; the
  // board's `runs` collection carries the roster needed to sync it.
  for (const run of view.runs || []) {
    const entityId = entityIdOf(run);
    if (entityId) rows.set(entityId, run);
  }
  for (const row of items) {
    const entityId = entityIdOf(row);
    if (entityId) rows.set(entityId, row);
  }
  return rows;
}

async function workspacesToRead(context, view) {
  const items = projectRosterRows(view);
  const rows = workspaceRows(view, items);
  if (lazyViewReadsEnabled(context.deviceId)) {
    const selection = { active: 0, recent: 0, projectOwner: 0 };
    syncDiagnostics.selected(context.syncTurn?.diagnostic, selection);
    return { order: [], rows, routed: null, activeIds: new Set(), selection, rosterBaseRows: new Map() };
  }
  const activeIds = cacheableEntityIds({ items });
  const owners = projectConversationIds(view);
  const active = [...new Set([...activeIds, ...owners])];
  const recent = await recentStillHoldingData(context, items, new Set(active));
  const routed = routedEntityId(App.route, view);
  const order = [...new Set([...(routed ? [routed] : []), ...active, ...recent])].filter((id) => rows.has(id));
  const conversations = (ids) => ids.reduce((count, id) => count + (rows.get(id)?.agents || []).length, 0);
  const selection = { active: conversations(activeIds), recent: conversations(recent), projectOwner: conversations(owners) };
  syncDiagnostics.selected(context.syncTurn?.diagnostic, selection);
  const rosterBaseRows = new Map((view.items || []).map((row) => [entityIdOf(row), row]));
  return { order, rows, routed, activeIds: new Set(activeIds), selection, rosterBaseRows };
}

/** The Recent rows worth reading: aged out first, then asked what survived.
 *  A row whose data all expired is left cold — the reader has not been near it
 *  for three days, and a push will fill it if they go back. */
async function recentStillHoldingData(context, items, seen) {
  const recent = [];
  for (const entry of inboxEntries({ items }).recent) {
    const entityId = entry.entityId;
    if (!entityId || seen.has(entityId) || !context.active()) continue;
    seen.add(entityId);
    recent.push(entityId);
  }
  const { kept } = await expireWorkspacesData(context.deviceId, recent, Date.now(), context.active);
  const holdingData = new Set(kept.filter((address) => isWorkspaceDataKind(address.kind)).map((address) => address.entityId));
  return recent.filter((entityId) => holdingData.has(entityId));
}

/** Step 4: a row the board still lists but whose work is over keeps nothing.
 *  The push that said so evicts it as it lands — but a tab that was not open
 *  to hear it boots to a board that already says the row is over, and the rule
 *  has to hold there too. */
async function evictRowsThatAreOver(context, view, fence) {
  for (const row of view.items || []) {
    if (!context.active()) return;
    const entityId = entityIdOf(row);
    if (!entityId || !isFinishedState(row.state)) continue;
    // A push since the board was read is the row's newer word, and its own
    // applier evicted the data if that word was "over".
    if (pushedSince(addressOf(context, entityId, "row"), fence)) continue;
    await evictWorkspaceData(context.deviceId, entityId, context.active);
  }
}

/** Step 4, the other half: an entity the board has stopped naming altogether
 *  is gone — the row is the board's to list and the board's to remove, so the
 *  row goes with the data. Another device's records are another device's
 *  business. Any newer cache publication can name an owner the captured board
 *  had not heard of yet, including a data-only push or its delayed read. */
async function dropWhatTheBoardStoppedNaming(context, view, passStartedAt, fence) {
  const named = entitiesTheBoardNames(view);
  const visible = new Set((view.items || []).map(entityIdOf));
  const hiddenRuns = new Set((view.runs || []).map(entityIdOf).filter((id) => id && !visible.has(id)));
  const changedEntity = (entityId) => entityChangedSince(addressOf(context, entityId, "row"), fence);
  for (const cachedId of await cachedEntityIds(context.deviceId)) {
    if (!context.active()) return;
    if (!named.has(cachedId)) {
      if (!changedEntity(cachedId)) await dropUnnamedEntity({ ...context,
        active: () => context.active() && !changedEntity(cachedId) }, cachedId);
    } else if (hiddenRuns.has(cachedId)) {
      await dropOlderHiddenRow(context, cachedId, passStartedAt);
    }
  }
}

/** Keep the live conversation's records, but remove an older inbox row:
 *  `taskFeed` appends standalone row records to the board's `items`, and an
 *  unwatched run is deliberately absent from that list. A state push after
 *  this pass began owns a newer row and must not be erased. */
async function dropOlderHiddenRow(context, entityId, passStartedAt) {
  const address = addressOf(context, entityId, "row");
  const row = await readCached(address);
  if (!context.active()) return;
  if (row && row.at < passStartedAt) await deleteCached([address]);
}

const entitiesTheBoardNames = (view) => {
  const named = new Set();
  for (const row of [...(view.items || []), ...(view.runs || [])]) {
    const entityId = entityIdOf(row);
    if (entityId) named.add(entityId);
  }
  // A project is not a work row, but its tasks are cached under its id
  // (core/trackerCache.js) — so a project the lists still name is still named
  // here, and one that has gone takes its tasks with it.
  for (const projectId of projectIds(view)) named.add(projectId);
  for (const scope of projectTerminalScopes(view.projects)) named.add(directoryCacheId(scope));
  return named;
};

/**
 * Everything an unnamed entity holds — except the task surface's records.
 *
 * Tasks LEFT the board (core/taskCache.js): no `board.list` names one, no
 * pass fills one, and nothing but the task surface itself ever writes one. So
 * "the board stopped naming it" is not news about a task — it is the
 * standing state of every task there is, and a pass that read it as a
 * departure would take the records back out on every boot, reconnect and tab
 * return. The surface's mount-from-cache frame would then be a frame nobody
 * ever sees.
 *
 * Only the kind is exempt, and only from this rule: everything else the entity
 * holds still goes, a Done or a Delete still takes a task's records with the
 * rest (core/cacheLifetime.js), and the 72 h sweep still ages them out.
 */
async function dropUnnamedEntity(context, entityId) {
  const taskRecords = await cachedSubKeys(context.deviceId, entityId, TASK_RECORD_KIND);
  if (!context.active()) return;
  if (!taskRecords.length) {
    await evictEntity(context.deviceId, entityId, { still: context.active });
    return;
  }
  const held = await cachedAddresses({ deviceId: context.deviceId, entityId });
  if (!context.active()) return;
  await deleteCached(held.filter((address) => address.kind !== TASK_RECORD_KIND), { still: context.active });
}

// ─── Step 3: one workspace ───────────────────────────────────────────────────

/** Optional checkout bodies only run after the foreground and inbox phases. */
async function syncWorkspaceExtras(context, entityId, row) {
  if (lazyViewReadsEnabled(context.deviceId)) return true;
  const priority = "background";
  const scope = gitScopeOf(row);
  if (!scope) return true;
  // A previous lifetime's file refresh may never land. Recovery takes over
  // the held bodies once; ordinary passes on this session leave them alone.
  // At most RECENT_FILES per workspace; threads stay ahead of these bodies.
  const filesRecovered = !context.recoverFiles || await rereadHeldFiles(context, entityId, scope);
  await syncPatches(context, entityId, scope, unpushedCommits(await heldValue(context, entityId, "log")), priority);
  await syncWorkingDiff(context, entityId, row, priority);
  return filesRecovered;
}

const workspaceReaders = {
  scope: gitScopeOf,
  terminalScope: terminalScopeOf,
  status: (context, id, row, priority) => syncStatus(context, id, gitScopeOf(row), priority),
  tree: (context, id, row, path, priority) => listTrees(context, id, gitScopeOf(row), [path], priority),
  terminals: syncTerminals,
  log: (context, id, row, priority) => syncLog(context, id, gitScopeOf(row), priority),
  unpushed: (context, id, row, priority) => syncUnpushed(context, id, gitScopeOf(row), priority),
  visibleDiff: (context, id, row, priority) => pullWorkingDiff(context, id, row, priority, { patch: false }),
  thread: syncThread,
  extras: syncWorkspaceExtras,
};

/** The status, asked conditionally: the `status_key` the cache holds is the
 *  same key `git.status` answers with, so holding it is proof there is nothing
 *  to fetch and the answer says only that. */
async function syncStatus(context, entityId, scope, priority) {
  const held = await heldValue(context, entityId, "status");
  const params = held?.status_key ? { ...scope, if_status_key: held.status_key } : scope;
  await readWhole(context, addressOf(context, entityId, "status"), { method: "git.status", params, priority });
}

async function listTrees(context, entityId, scope, paths, priority) {
  for (const path of paths) {
    if (!context.active()) return;
    await readWhole(
      context,
      addressOf(context, entityId, "tree", path),
      { method: "fs.tree", params: { ...scope, path }, priority },
      (listing) => ({ path: listing.path || "", entries: listing.entries || [] }),
    );
  }
}

async function syncTerminals(context, entityId, row, priority) {
  const scope = terminalScopeOf(row);
  if (!scope) return;
  await readWhole(
    context,
    addressOf(context, entityId, "terminals"),
    { method: "term.list", params: scope, priority },
    (answer) => ({ tabs: answer.terminals || [] }),
  );
}

/** Original project sources are separate terminal owners, even plain folders. */
async function projectTerminalReads(context) {
  const capabilities = bridgeCapabilities(context.deviceId);
  const scopes = capabilities.term?.projectSources ? projectTerminalScopes(await heldValue(context, "", "projects")) : [];
  if (!context.active()) return [];
  reconcileProjectTerminalSubscriptions(context, capabilities.changes?.projectSources ? scopes : []);
  // Subscriptions are prepared with the ownership lists, but roster reads
  // belong to the planner. Their readiness must never delay its foreground.
  let readiness;
  return scopes.map((scope) => ({
    entityId: directoryCacheId(scope),
    async read() {
      readiness ??= settledWithin(subscriptionsSettledFor(context.deviceId), GREETING_WAIT_MS);
      await readiness;
      await readProjectTerminals(context, scope);
    },
  }));
}

async function syncProjectTerminals(context) {
  for (const read of await projectTerminalReads(context)) await read.read();
}

async function readProjectTerminals(context, scope) {
  if (!context.active() || !bridgeCapabilities(context.deviceId).term?.projectSources) return;
  const fence = pushFence();
  const address = addressOf(context, directoryCacheId(scope), "terminals");
  const guarded = { ...context, call: (method, params, envelope) =>
    projectTerminalRpc(contextFor(context.deviceId), method, params, (verb, fields) => {
      if (!context.active()) throw new Error("Project terminal roster read was superseded.");
      return context.call(verb, fields, envelope);
    }) };
  const answer = await ask(guarded, "term.list", scope, "background", address);
  if (answer && context.active()) await writeProjectTerminalRoster(context, scope, answer.terminals || [], { fence });
}

const HTTP_OFF_ROUTE_TERMINAL_WATCHES = 2;
const usesHttp = (deviceId) => contextFor(deviceId)?.session?.transport === "http";

function projectTerminalCoverage(deviceId, scopes) {
  if (!usesHttp(deviceId)) return scopes.map((scope) => ({ scope, priority: "foreground" }));
  const route = App.route;
  const projectId = route?.deviceId === deviceId ? route.projectId : undefined;
  return [
    ...scopes.filter((scope) => scope.project_id === projectId).map((scope) => ({ scope, priority: "foreground" })),
    ...scopes.filter((scope) => scope.project_id !== projectId).slice(0, HTTP_OFF_ROUTE_TERMINAL_WATCHES)
      .map((scope) => ({ scope, priority: "background" })),
  ];
}

function watchProjectTerminal(deviceId, id, scope, priority) {
  return watchChanges({ ...subscriptionShape(deviceId), id: `s-project-term:${id}`,
    scope: { kind: "project_source", ...scope }, kinds: ["terminals"],
    mode: "realtime", priority, optional: true,
    catchUp: () => {
      const context = syncContext(contextFor(deviceId));
      if (holdingLock && context) return readProjectTerminals(context, scope);
    },
  });
}

function reconcileProjectTerminalSubscriptions({ deviceId }, scopes) {
  let held = projectTerminalSubscriptions.get(deviceId);
  if (!held) projectTerminalSubscriptions.set(deviceId, held = new Map());
  const wanted = new Map(projectTerminalCoverage(deviceId, scopes).map((entry) => [directoryCacheId(entry.scope), entry]));
  for (const [id, { watcher, priority }] of held) {
    if (wanted.get(id)?.priority === priority) continue;
    watcher.dispose();
    held.delete(id);
  }
  const added = [];
  for (const [id, { scope, priority }] of wanted) {
    if (held.has(id)) continue;
    held.set(id, { watcher: watchProjectTerminal(deviceId, id, scope, priority), priority });
    if (priority === "foreground") added.push(scope);
  }
  return added;
}

/** The commits this checkout has that its push target does not, newest first.
 *  `git.unpushed` answers one aggregate diff and no commit list, so the list
 *  is the log's own: the bridge marks every commit ahead of the base. */
const unpushedCommits = (log) => (log?.commits || []).filter((commit) => commit.ahead_of_base);

/** The commit list, read forward from the newest hash the cache holds — or the
 *  latest 20 when it holds none. */
async function syncLog(context, entityId, scope, priority) {
  const address = addressOf(context, entityId, "log");
  const fence = pushFence();
  const held = await heldValue(context, entityId, "log");
  const params = held?.newest ? { ...scope, since: held.newest } : { ...scope, limit: LATEST_COMMITS };
  const answer = await ask(context, "git.log", params, priority, address);
  if (!answer || !context.active()) return;
  await mergeCachedAtomically(address, (current) =>
    context.active() && !pushedSince(address, fence) ? mergedLog(current, answer) : null);
}

/**
 * The commit record after an answer.
 *
 * A `reset` means the history under the cursor moved — a rebase, a reset, a
 * hash this checkout has never heard of — so the answer replaces what was
 * held rather than being prepended to it. Anything else is the commits since
 * the cursor, in front of the ones already there, deduplicated by hash.
 *
 * The flag itself is what one answer said and does not go into the record: a
 * reader finding it there later would read it as news about the record.
 */
export function mergedLog(held, answer) {
  const { reset, ...rest } = answer;
  const arriving = answer.commits || [];
  const previous = reset ? [] : (held?.commits || []);
  const arrived = new Map(arriving.map((commit) => [commit.hash, commit]));
  const kept = new Set(previous.map((commit) => commit.hash));
  // An answer carrying nothing the record does not already hold leaves the
  // record's own ORDER alone. Another writer reached it first with more of
  // this history than this answer walked, and putting these commits back in
  // front of it would stand an older commit at the head of the list. What the
  // answer says about each commit is still the newer word: a hash is fixed,
  // but `ahead_of_base` is true until the branch is pushed and false after,
  // and a record keeping its own copy of that would go on calling a published
  // commit unpushed with no read left to correct it.
  const commits = arriving.every((commit) => kept.has(commit.hash))
    ? previous.map((commit) => arrived.get(commit.hash) || commit)
    : [...arriving, ...previous.filter((commit) => !arrived.has(commit.hash))];
  return { ...rest, commits, more: moreAfter(held, answer, previous), newest: newestAfter(held, answer, commits) };
}

/** Whether history reaches back past the last commit the record holds.
 *
 *  A cursored read walks forward from the record's newest hash to HEAD, so
 *  what it says about there being more is about the window it walked and not
 *  about the end of a list it never reached — a caught-up checkout answers no
 *  commits and `more: false`. Where the record's own commits are still the
 *  tail of the list, the record's own answer stands; where they are gone — a
 *  reset, or a pushed window that does not reach them — the answer's does. */
const moreAfter = (held, answer, previous) => (previous.length ? (held.more ?? answer.more) : answer.more);

/**
 * The commit record after a pushed history.
 *
 * A push has no cursor to answer from: a `git` item carries the head of the
 * history as it stands, never the commits since anything. So the record's own
 * commits survive only where that window still reaches the hash the record was
 * reading forward from. Where it does not — a rebase, a reset, or more commits
 * than a window holds landing at once — the held commits cannot be shown to be
 * behind the window's, and a whole recent history is worth more than an older
 * one with a hole in it that nothing will ever come back for.
 */
export function windowedLog(held, window) {
  const reaches = (window.commits || []).some((commit) => commit.hash === held?.newest);
  return mergedLog(reaches ? held : null, window);
}

/** The cursor the record reads forward from next: the newest commit the record
 *  is left holding, else what the answer named, else the cursor it already
 *  had.
 *
 *  The record's own head leads because a walk is answered newest first from
 *  HEAD — so the two agree, except where another writer got to the record
 *  with more of the history than this answer walked. There the record is what
 *  the next read must read forward from.
 *
 *  A reset takes the last of the three with it. The hash this cache was
 *  reading from is one the checkout no longer has, so keeping it would have
 *  the next read ask after it again and be answered `reset` again, for ever.
 *  With no cursor the next read asks for the latest commits, which is what a
 *  cache that knows nothing of a history asks for. */
const newestAfter = (held, answer, commits) =>
  commits[0]?.hash || answer.newest || (answer.reset ? null : held?.newest || null);

/** The unpushed commits, without the patch that rides with them: the Records
 *  table holds the base, the commit list and the diff key, and the patch
 *  behind each commit is its own record under its own cap. */
const unpushedRecord = (answer) => {
  const record = { ...answer };
  delete record.patch;
  return record;
};

// A pushed summary has a key but no diff shape. Only a held full shape can
// accept an unchanged answer without leaving the review's metadata missing.
const unpushedDiffKey = (held) => {
  if (!held?.base || !held.stat || !Array.isArray(held.files) || !held.file_edited_at
    || typeof held.published !== "boolean") return null;
  return typeof held.diff_key === "string" ? held.diff_key : null;
};

async function syncUnpushed(context, entityId, scope, priority) {
  // Without the aggregate patch: this record never held it — `unpushedRecord`
  // deletes it on arrival — and asking for it anyway put most of a megabyte on
  // the wire for every cold pass. A reader opening the review asks for the
  // body itself, from the pane, uncapped.
  const key = unpushedDiffKey(await heldValue(context, entityId, "unpushed"));
  const params = { ...scope, patch: false, ...(key ? { if_diff_key: key } : {}) };
  return readWhole(
    context,
    addressOf(context, entityId, "unpushed"),
    { method: "git.unpushed", params, priority },
    unpushedRecord,
  );
}

/** The patches behind the unpushed commits: the first twenty, and only the
 *  ones not already held or known to exceed the warming cap.
 *
 *  Read under the cap, which is what a cache asks under: a commit over it is
 *  answered with the file headers, which are not kept. A separate size marker
 *  keeps future passes and pushes off the wire without posing as a patch.
 *  A reader opening it asks from the pane, uncapped, and keeps it in pages
 *  (#95); that read never consults the warming marker. */
async function syncPatches(context, entityId, scope, commits, priority) {
  if (lazyViewReadsEnabled(context.deviceId)) return;
  const hashes = (commits || [])
    .map((commit) => commit.hash)
    .filter(Boolean)
    .slice(0, UNPUSHED_COMMITS_MAX);
  const [held, skipped] = await Promise.all([
    cachedSubKeys(context.deviceId, entityId, PATCH_RECORD_KIND),
    cachedSubKeys(context.deviceId, entityId, PATCH_WARMING_SKIP_KIND),
  ]);
  if (!context.active()) return;
  const wanted = new Set(hashes);
  await dropStalePatches(context, entityId, held, wanted);
  await dropStalePatches(context, entityId, skipped, wanted, PATCH_WARMING_SKIP_KIND);
  for (const hash of hashes) {
    if (held.includes(hash) || skipped.includes(hash) || !context.active()) continue;
    await warmPatch(context, entityId, scope, hash, priority);
  }
}

async function warmPatch(context, entityId, scope, hash, priority) {
  if (lazyViewReadsEnabled(context.deviceId)) return;
  const address = addressOf(context, entityId, PATCH_RECORD_KIND, hash);
  const fence = pushFence();
  const answer = await ask(context, "git.show", { ...scope, hash, max_bytes: COMMIT_PATCH_MAX_BYTES }, priority, address);
  if (!answer || !context.active() || removedSince(address, fence)) return;
  if (answer.truncated || !withinBytes(answer.patch, COMMIT_PATCH_MAX_BYTES)) {
    const marker = addressOf(context, entityId, PATCH_WARMING_SKIP_KIND, hash);
    await mergeCachedTogether([marker], () => [
      context.active() && !removedSince(marker, fence) ? { over_cap: true } : null,
    ]);
    return;
  }
  await writeCached(address, answer);
}

/** A patch for a commit that is no longer unpushed has been published: it is
 *  in the log like every other commit, and nobody is reviewing it here. One
 *  kept in pages (#95) goes with them, as does its warming size marker. */
async function dropStalePatches(context, entityId, held, wanted, kind = PATCH_RECORD_KIND) {
  if (!context.active()) return;
  const stale = held.filter((hash) => !wanted.has(commitPatchParams(hash).hash)).map((hash) => addressOf(context, entityId, kind, hash));
  if (!stale.length) return;
  if (kind === PATCH_RECORD_KIND) for (const head of stale) await dropBodyPages(head);
  await deleteCached(stale);
}

/** Which verb answers this row's working-tree diff, and what to name the read
 *  so a view asking for the same body shares it.
 *
 *  `patch: false` asks for the shape without the hunks — the stat, the
 *  per-file rows and the key that names the body. A read that names it is a
 *  different read from one that does not, so it rides the key too: two callers
 *  wanting different things must never be folded into one answer. */
function diffRead(row, held, { patch = true } = {}) {
  const runId = row.run_id;
  const method = runId ? "run.diff" : "worktree.diff";
  const repository = runId ? `run:${runId}` : `worktree:${row.project_id}:${row.worktree_id}`;
  const base = runId ? { run_id: runId } : { project_id: row.project_id, worktree_id: row.worktree_id };
  const asked = patch ? base : { ...base, patch: false };
  return { method, repository, params: held?.diff_key ? { ...asked, if_diff_key: held.diff_key } : asked };
}

/**
 * The working-tree diff, as a PASS asks for it: the stat, the per-file rows
 * and the key, and none of the hunks.
 *
 * The body is the largest thing a workspace holds — three quarters of a
 * megabyte on a checkout with real work in it — and a pass that pulled one per
 * workspace put megabytes on the wire before the reader had opened anything.
 * Over a phone's relayed path that is the first ten seconds of every session
 * spent on hunks nobody is looking at, and it is what the reader's own
 * connection was competing with.
 *
 * Nothing goes blank for it: the Changes surface reads the wire itself when it
 * mounts over a record the sync layer wrote (`core/changesReview.js`,
 * `bodyOnly`), which it already did before this — the pass's body was being
 * fetched twice over.
 */
async function syncWorkingDiff(context, entityId, row, priority) {
  if (await readCached(addressOf(context, entityId, "diff"))) return;
  await pullWorkingDiff(context, entityId, row, priority, { patch: false });
}

async function pullWorkingDiff(context, entityId, row, priority, { patch = true } = {}) {
  // Drain before joining the coordinator: its own background loader cannot
  // await a foreground reader which is joining that same pending answer.
  const address = addressOf(context, entityId, "diff");
  if (priority === "background") await beforeBackgroundRead(context, address);
  const before = await readCached(address);
  const fence = pushFence();
  const { method, repository, params } = diffRead(row, before?.value, { patch });
  const key = rpcReadKey({
    deviceId: context.deviceId,
    requestScope: context.requestScope,
    repository,
    call: context.call,
    method,
    params,
  });
  const diff = await coordinatedRead({
    key,
    priority,
    active: context.active,
    load: (envelope) => callWhileActive(context, method, params, envelope, address),
  }).catch(() => null);
  if (!diff || diff.unchanged || !context.active()) return;
  // The mounted surface or another tab can write without a push. Compare
  // the captured write inside the transaction, including an absent record.
  await mergeCachedRecordsTogether([address], ([current]) => [
    context.active() && !pushedSince(address, fence) && recordWriteOf(current) === recordWriteOf(before)
      ? diffRecord(current?.value, diff, row) : null,
  ]);
}

/** Whether a diff answer carries a patch the record can hold: one not cut, and
 *  within the record's cap. A shape without one is a diff whose hunks are read
 *  a file at a time, and the patch held from before it moved is not its own. */
const carriesItsPatch = (diff) =>
  diff.patch !== undefined && !diff.truncated && withinBytes(diff.patch, WORKING_DIFF_MAX_BYTES);

/** The diff record after a new body, wherever the body came from. The body
 *  replaces what was held; which project the diff belongs to is nothing the
 *  wire knows about and stays where it was put. A body in hand is the end of
 *  whatever staleness put the record here.
 *
 *  A patch too big for the record, or cut, is left out of it (#95), and so is
 *  one the answer did not carry: the files, the stat and the key are still the
 *  diff's own, and the review surface draws from them a file at a time, each
 *  file's hunks kept on their own. */
const diffRecord = (held, diff, row) => {
  const record = { ...held, ...diff, stale: false, projectId: row?.project_id || held?.projectId || null };
  if (carriesItsPatch(diff)) return record;
  delete record.patch;
  delete record.truncated;
  return record;
};

/** The record after a push that HAD a diff and could not send it: too big for
 *  the cap. The body held is the last one anybody saw, so it stays on screen —
 *  marked, so the surface that opens it reads the real one once rather than
 *  showing yesterday's tree for ever. */
const staleDiffRecord = (held) => (!held || held.stale ? null : { ...held, stale: true });

// A visible catch-up can start before roster hydration or from a push tip
// carrying only the address. Use the same boundary as the opening rail.
function unreadCursor(context, mounted, agent) {
  const visible = mounted ? visibleSyncThread(context.deviceId)?.unreadAfter : undefined;
  const cursor = agent.unreadAfter !== undefined ? agent.unreadAfter : unreadPageCursor(agent);
  // Prefer a concrete unread boundary over a lagging zero-count summary.
  if (Number.isFinite(visible)) return visible;
  return cursor !== undefined ? cursor : visible;
}

async function syncThread(context, entityId, agent, priority) {
  const target = addressOf(context, entityId, THREAD_RECORD_KIND, agent.conversation_id || agent.id);
  const mounted = threadReadIsVisible(context, target);
  const opening = context.session?.bridgeEpoch?.current()?.opening;
  const reader = { ...context, active: () => context.active() && context.session?.bridgeEpoch?.current()?.opening === opening };
  return syncThreadWindow({
    deviceId: context.deviceId,
    session: mounted ? context.session : null,
    unreadAfter: unreadCursor(context, mounted, agent),
    revalidate: context.revalidateThread,
    opening,
    call: (method, params, envelope) => callWhileActive(reader, method, params, envelope, target),
    active: reader.active,
    entityId,
    agentId: agent.id,
    conversationId: agent.conversation_id,
    threadId: agent.thread_id,
    priority: mounted ? "foreground" : priority,
  });
}

// Inbox can paint dozens of unproven Mark all read bounds at once.
// Warm them only on the sync owner, behind its visible reads and through
// the same two background slots. A click still uses the demand path.
export async function warmInboxThread(row, wanted) {
  const { deviceId, entityId, agentId, conversationId, threadId } = row;
  const context = syncContext(contextFor(deviceId));
  if (!holdingLock || !context?.session) return;
  const target = addressOf(context, entityId, THREAD_RECORD_KIND, conversationId || agentId);
  const active = () => context.active() && wanted() && !threadReadIsVisible(context, target);
  const agent = { id: agentId, conversation_id: conversationId, thread_id: threadId, unreadAfter: row.unreadAfter };
  while (active()) {
    const pass = passInFlight(deviceId);
    if (pass) { await pass; continue; }
    const window = warmWindows.get(context.session) || {};
    warmWindows.set(context.session, window);
    const idle = () => active() && warmWindows.get(context.session) === window;
    await syncThread({ ...context, active: idle }, entityId, agent, "background").catch(() => false);
    // Only an intervening pass gets a retry, never a network failure.
    if (warmWindows.get(context.session) === window) return;
  }
}

// ─── Step 0: the three subscriptions ─────────────────────────────────────────
//
// `s-inbox` carries every workspace's state and conversation in realtime —
// that is the inbox, and it is what the reader is looking at whatever page
// they are on. `s-background` carries every workspace's git, files and shells
// on a 30 s cooldown. `s-active` carries the same kinds for the one workspace
// the reader is standing in, in realtime, and is re-issued when they move.

const subscriptionShape = (deviceId) => ({
  deviceId,
  refresh: NOTHING,
  // A push carries bodies, so a hidden tab writing them is a hidden tab that
  // paints instantly when it comes back. Nothing here is a read to defer.
  pausesWhileHidden: false,
  captureCoverage: true,
  onChanges: (items, coverage) => applyChanges(items, deviceId, coverage),
});

/** The three watchers, and the one that follows the reader — taken out before
 *  the pass reads (`heldBeforeReading` says how long it waits for them).
 *
 *  The routed workspace is resolved again at the end of the pass rather than
 *  carried from here: a pass is six or eight reads per workspace long and the
 *  reader walks off mid-way through it. Standing the active subscription up on
 *  where they were when it started would leave the workspace on screen with no
 *  realtime watcher at all. */
async function subscribeDevice(context) {
  const deviceId = context.deviceId;
  const lazyReads = lazyViewReadsEnabled(deviceId);
  const previous = subscriptions.get(deviceId);
  if (previous && previous.lazyReads !== lazyReads) {
    disposeDeviceSubscription(previous);
    subscriptions.delete(deviceId);
  }
  if (!subscriptions.has(deviceId)) {
    const shape = subscriptionShape(deviceId);
    subscriptions.set(deviceId, {
      inbox: watchChanges({
        ...shape,
        id: "s-inbox",
        scope: "all",
        kinds: inboxPushKinds(deviceId).filter((kind) => !lazyReads || kind !== "thread"),
        mode: "realtime",
        priority: "foreground",
      }),
      background: watchChanges({
        ...shape,
        id: "s-background",
        scope: "all",
        kinds: lazyReads ? ["terminals"] : ["git", "files", "terminals"],
        mode: { batch_ms: BACKGROUND_COOLDOWN_MS },
        priority: "background",
      }),
      active: null,
      activeId: null,
      lazyReads, thread: null, threadEntityId: null,
    });
  }
  followVisibleThread(deviceId);
  await refollowRoute(deviceId);
}

function disposeDeviceSubscription(held) {
  held.inbox.dispose();
  held.background.dispose();
  held.active?.dispose();
  held.thread?.dispose();
}

// Device sync owns unseen conversation summaries. Only a mounted chat asks
// for transcript pushes; changing the rail's owner replaces this subscription.
function followVisibleThread(deviceId) {
  const held = subscriptions.get(deviceId);
  if (!held) return;
  const wanted = held.lazyReads ? visibleSyncThread(deviceId)?.entityId || null : null;
  if (held.threadEntityId === wanted) return;
  held.thread?.dispose();
  held.threadEntityId = wanted;
  held.thread = wanted ? watchChanges({ ...subscriptionShape(deviceId), id: "s-thread",
    entity: wanted, kinds: ["thread"], mode: "realtime", priority: "foreground",
    catchUpOnHold: true,
    catchUp: () => catchUpVisibleThread(deviceId, wanted),
  }) : null;
}

const recoverScopes = (deviceId, reason) =>
  reason === "visibility" ? wakeScopedSync(deviceId) : captureScopedSync(deviceId);

function followLiveChat(deviceId) {
  const previous = liveChatOwners.get(deviceId);
  if (previous?.owns()) { previous.follow(); return; }
  previous?.dispose();
  liveChatOwners.delete(deviceId);
  const context = syncContext(contextFor(deviceId));
  if (context?.active() && context.session.watchStream?.carriedData && lazyViewReadsEnabled(deviceId)) {
    liveChatOwners.set(deviceId, startVisibleChat(context, true));
  }
}

// Start before subscription settlement. A subscription ACK still owns its
// independent gap repair. Changing visits releases the wait on the old page
// without granting its late answer permission to write.
function startVisibleChat(context, application = false) {
  const { deviceId } = context;
  const opening = context.session.bridgeEpoch?.current()?.opening;
  let current, stop;
  let disposed = false;
  let closing = liveChatClosures.get(context.session) || Promise.resolve();
  const owns = () => !disposed && context.active() && context.session.bridgeEpoch?.current()?.opening === opening;
  function retire() {
    const previous = current;
    current = null;
    previous?.release();
    if (application && previous) {
      closing = Promise.all([closing, previous.live?.dispose()]).then(() => {});
      liveChatClosures.set(context.session, closing);
    }
  }
  function dispose() {
    disposed = true;
    stop?.();
    retire();
  }
  function follow(refresh = false) {
    if ((!refresh && current?.active()) || !owns()) return;
    retire();
    const captured = captureVisibleSyncThread(deviceId);
    if (!captured) return;
    const { entityId, agentId, conversationId, threadId } = captured.identity;
    const active = () => owns() && captured.active();
    const agent = { id: agentId, conversation_id: conversationId, thread_id: threadId };
    const read = ({ revalidate = false, active: takeover = active } = {}) =>
      syncThread({ ...context, active: () => active() && takeover(), revalidateThread: revalidate }, entityId, agent, "foreground").catch(() => false);
    const bootstrap = (options) => {
      acknowledgeThreadCoverage(context.session);
      return read(options);
    };
    let release;
    const retired = new Promise((resolve) => { release = resolve; });
    const visit = { active, entityId, agent, release, pending: true };
    const page = application ? closing.then(async () => {
      if (!active() || current !== visit) return false;
      visit.live = liveVisibleThread(context, entityId, agent, active, bootstrap);
      return await visit.live?.ready || (active() && read());
    }) : liveChatOwners.get(deviceId)?.pendingPage(entityId, agent) || read();
    trackVisibleRead(context.adapter, Promise.race([page, retired]));
    visit.page = page.finally(() => { visit.pending = false; });
    current = visit;
  }
  async function thread(reader, entity, agent, priority) {
    const visit = current;
    if (visit && matchesVisit(visit, entity, agent) && await visit.page && visit.active()) return;
    return syncThread(reader, entity, agent, priority);
  }
  if (application) stop = context.session.onClose?.(dispose);
  follow();
  const pendingPage = (entityId, agent) => current?.active() && current.pending && matchesVisit(current, entityId, agent)
    ? current.page : null;
  return { owns, dispose, follow, pendingPage, readers: { ...workspaceReaders, thread } };
}

function liveVisibleThread(context, entityId, agent, active, bootstrap) {
  const session = context.session;
  const watch = session.watchStream;
  if (!agent.thread_id || !watch?.carriedData) return null;
  const address = addressOf(context, entityId, THREAD_RECORD_KIND, agent.conversation_id || agent.id);
  const live = followProjectedView({ session, address, threadId: agent.thread_id, active, bootstrap });
  const status = followProjectedView({
    session, address: addressOf(context, entityId, "row"), active,
    definition: {
      resource: `/v2/agents/${encodeURIComponent(agent.id)}`, field: "liveAgentStatus",
      target: { topic: "agent", agent_id: agent.id }, validData: validViewItems,
    },
    apply: (held, data) => held && { ...held, agents: patchViewItems(Array.isArray(held.agents) ? held.agents : [], data.items, data.removed || []) },
  });
  return { ready: live.ready, dispose: () => Promise.all([live.dispose(), status?.dispose()]) };
}

function matchesVisit({ entityId, agent }, entity, next) {
  return entity === entityId && next.id === agent.id && (next.conversation_id || next.id) === (agent.conversation_id || agent.id)
    && (!next.thread_id || next.thread_id === agent.thread_id);
}

function catchUpVisibleThread(deviceId, entityId) {
  const captured = captureVisibleSyncThread(deviceId);
  const context = syncContext(contextFor(deviceId));
  if (!holdingLock || !context || captured?.identity.entityId !== entityId) return;
  acknowledgeThreadCoverage(context.session);
  const { agentId, conversationId, threadId } = captured.identity;
  const active = () => context.active() && captured.active();
  return trackVisibleRead(context.adapter, syncThread({ ...context, active }, entityId, {
    id: agentId, conversation_id: conversationId, thread_id: threadId,
  }, "foreground"));
}

/**
 * Wait for coverage before runtime lists (#142) where the reader
 * has something cached to look at meanwhile. A device the cache holds nothing
 * for reads at once: its reader sees nothing until it does, and a subscribe
 * can take as long as any receipted call.
 *
 * The wait is bounded like the greeting and saves a pass; it does not close
 * the gap. A subscription that lands after the reads were asked is what does
 * that, whichever way the reads came to be first (`subscriptionLanded`).
 */
async function heldBeforeReading(context) {
  if (!(await readCached(addressOf(context, "", "feed")))) return;
  await settledWithin(subscriptionsSettledFor(context.deviceId), GREETING_WAIT_MS);
}

/** The subscriptions a pass stands on. The active one is a realtime copy of
 *  part of the background one, so its landing late opens no gap. */
const PASS_SUBSCRIPTIONS = new Set(["s-inbox", "s-background"]);

/** Per device, the session a pass has started reading: the reads it asks are
 *  covered by whatever the bridge held at the time, and no more. */
const readingSessions = new Map();
const observedReadGroups = new Map();

// If coverage arrived after an early read started, even an in-flight
// snapshot might predate the ACK. Join a trailing read for that gap.
function repairEarlyRead(deviceId, session, subscriptionId) {
  if (subscriptionId !== "s-inbox") return;
  const pass = passes.get(deviceId);
  if (!pass?.visibleChat || pass.reading || pass.session !== session) return;
  trackVisibleRead(contextFor(deviceId)?.adapter, wakeScopedSync(deviceId).catch(() => []));
}

/** The bridge now holds a subscription a pass on this session read without:
 *  whatever changed between that read and this answer was recorded for
 *  nobody. Read again once the pass that is out, if one is, has finished — or
 *  not at all where that pass has yet to ask for anything, since everything
 *  it reads is read after this. */
function subscriptionLanded(deviceId, subscriptionId) {
  if (!holdingLock || !PASS_SUBSCRIPTIONS.has(subscriptionId)) return;
  const session = sessionOf(deviceId);
  repairEarlyRead(deviceId, session, subscriptionId);
  if (session === null || readingSessions.get(deviceId) !== session) return;
  // File bodies and held diffs read before coverage can have missed a change.
  // Invalidate even while a subsequent pass waits for coverage: that pass
  // must take over recovery instead of trusting the earlier completed token.
  if (subscriptionId === "s-background") {
    fileRecoveries.delete(deviceId);
    diffRecoveries.delete(deviceId);
  }
  const running = passes.get(deviceId);
  if (running && !running.reading && !running.groups) return;
  void syncDevice(deviceId, subscriptionId === "s-inbox" ? "subscription-inbox" : "subscription-background");
}

/** The active subscription follows the reader: the workspace they are standing
 *  in is watched in realtime, and the one they left falls back to the
 *  background tier's cooldown. A route that names no workspace on this device
 *  leaves it with none. */
function followRoutedEntity(deviceId, entityId) {
  const held = subscriptions.get(deviceId);
  const wanted = entityId || null;
  if (!held || held.activeId === wanted) return;
  held.active?.dispose();
  held.active = null;
  held.activeId = wanted;
  if (!wanted) return;
  held.active = watchChanges({
    ...subscriptionShape(deviceId),
    id: "s-active",
    entity: wanted,
    kinds: held.lazyReads ? ["terminals"] : ["git", "files", "terminals"],
    mode: "realtime",
    priority: "foreground",
  });
}

/** The reader moved. Called from the one place every route is taken up
 *  (app.js `standOn`), so a move within a surface counts the same as a
 *  navigation: both can change which workspace is on screen.
 *
 *  A device whose pass has not taken its subscriptions out yet is not here to
 *  be told, and does not need to be: that pass resolves the route for itself
 *  when it does, and again when it ends. */
export function routeChanged() {
  if (!holdingLock) return;
  wakeThreadReads();
  for (const deviceId of [...subscriptions.keys()]) {
    void passes.get(deviceId)?.foreground?.();
    void refollowRoute(deviceId);
  }
  for (const deviceId of projectTerminalSubscriptions.keys()) {
    if (usesHttp(deviceId)) void refollowProjectTerminalCoverage(deviceId).catch(pushError);
  }
}

async function refollowProjectTerminalCoverage(deviceId) {
  const route = App.route;
  const context = syncContext(contextFor(deviceId));
  if (!context || !bridgeCapabilities(deviceId).changes?.projectSources) return;
  const scopes = projectTerminalScopes(await heldValue(context, "", "projects"));
  if (!context.active() || route !== App.route) return;
  const added = reconcileProjectTerminalSubscriptions(context, scopes);
  if (!added.length) return;
  await settledWithin(subscriptionsSettledFor(deviceId), GREETING_WAIT_MS);
  for (const scope of added) {
    if (route !== App.route) return;
    await readProjectTerminals(context, scope);
  }
}

async function refollowRoute(deviceId) {
  if (!contextFor(deviceId) || !subscriptions.has(deviceId)) return;
  // Off the records rather than off the `feed` this pass wrote: the workspace
  // the reader is standing in may have been made since (core/cachedRows.js).
  const entityId = await cachedRouteEntityId(deviceId, App.route);
  if (!subscriptions.has(deviceId)) return;
  followRoutedEntity(deviceId, entityId);
}

// ─── Applying a push ─────────────────────────────────────────────────────────

const BOARD_ENTITY = "board";

const validSession = (record) => Number.isSafeInteger(record?.session_started_ms)
  && Number.isSafeInteger(record?.last_activity_ms)
  && record.session_started_ms <= record.last_activity_ms;

async function writeSessionList(context, kind, incoming, before, options) {
  await replaceSessionList(addressOf(context, "", kind), kind, incoming, (held) => {
    if (before) before[kind] = held;
  }, context.sessionListObservations?.[kind], { ...options, active: context.active });
}

/** A record as a push carries it, marked so a read that was already out when
 *  it landed does not write its older answer over it. */
function writePushed(address, value, guard = null) {
  notePush(address);
  return guard ? mergeCachedAtomically(address, () => guard() ? value : null) : writeCached(address, value);
}

const pushQueues = new Map();
const pushError = (error) => console.warn("cache push application failed:", error);
const openPushEntity = (deviceId) => visibleSyncThread(deviceId)?.entityId || subscriptions.get(deviceId)?.activeId;

function queuesFor(context) {
  const held = pushQueues.get(context.deviceId);
  if (held?.scope === context.backgroundStreams) return held;
  held?.body.clear(); held?.background.clear(); held?.catchups.clear();
  const priority = (item) => item.owner === openPushEntity(context.deviceId) || item.entity_id === openPushEntity(context.deviceId);
  const background = createPushQueue({ priority, onChange: updateConnectionSync, onError: pushError, concurrency: 2,
    isBarrier: () => false,
    merge: (left, right) => left.run && right.run && left.replaceable && right.replaceable ? right : combinePushItems(left, right),
    apply: (scoped, item) => item.run ? item.run() : applyRemainder(scoped, item),
  });
  const body = createPushQueue({ priority, onChange: updateConnectionSync, onError: pushError, apply: async (scoped, item, connectionSnapshot) => {
    const applying = { ...scoped, connectionSnapshot, pushCompletions: [] };
    const before = await applyItem(applying, item);
    if (before) void prunePushedDrafts(applying, before).catch(() => {});
    return { settled: Promise.all(applying.pushCompletions) };
  } });
  const catchups = createThreadCatchups({
    onChange: updateConnectionSync,
    needed: async (request) => {
      const held = (await readCached(request.address))?.value;
      return catchupGenerationMatches(request, held)
        && catchupStillNeeded(request, held);
    },
    read: (request, active) => syncThread({ ...request.context, active }, request.entityId, request.agent, "background"),
  });
  const queues = { scope: context.backgroundStreams, active: context.ownerActive, body, background, catchups };
  pushQueues.set(context.deviceId, queues);
  return queues;
}

/** Diagnostic counts include jobs waiting before IndexedDB admission. Payload
 * items are retained inside coalesced jobs; these are work counts, not bytes. */
export function pushWorkInFlight(deviceId) {
  const queues = pushQueues.get(deviceId);
  return { ...(queues?.body.snapshot() || { running: 0, pending: 0 }),
    backgroundRunning: queues?.background.snapshot().running || 0,
    backgroundPending: queues?.background.snapshot().pending || 0 };
}

export const threadCatchupsInFlight = (deviceId) =>
  pushQueues.get(deviceId)?.catchups.snapshot() || { running: 0, pending: 0 };

const threadGenerationKey = (window) => JSON.stringify([window?.thread_id || "", Number(window?.thread_generation_revision || 0)]);

/** Legacy tips may learn their first identity from the read itself. A reset
 * leaves retired identities and a revision, preventing adoption after reset. */
function catchupGenerationMatches(request, held) {
  return threadGenerationKey(held) === request.generation
    || !request.agent.thread_id && legacyGenerationCanAdopt(held);
}

function catchupStillNeeded(request, held) {
  const through = Number(held?.deliveredSequence || 0);
  return through < request.sequence || Boolean(held?.repairThrough)
    || request.probeFrom !== undefined && through <= request.probeFrom;
}

function deferPush(context, entityId, key, run, replaceable = true) {
  if (!context.active()) return;
  const settled = queuesFor(context).background.enqueueApplied(context, [{ entity_id: key, owner: entityId, run, replaceable }], context.connectionSnapshot?.());
  context.pushCompletions?.push(settled);
}

async function applyChanges(items, deviceId, coverage) {
  const context = syncContext(contextFor(deviceId));
  if (!context) return Promise.resolve();
  if (!holdingLock) return wakeScopedSyncChanges(deviceId, items);
  // Recover each named scope once, even when the legacy task queue also needs the hint.
  context.scopedPushRecovery = wakeScopedSyncChanges(deviceId, items).catch(() => {});
  context.pushing = true;
  const queues = queuesFor(context);
  const admitted = admitGitPushes(context, admitEnvironmentPushes(context, items), coverage);
  const applied = await queues.body.enqueueApplied(context, admitted);
  await Promise.all(applied.map((job) => job?.settled));
}

function sameEntityCheckout(entityId, current, before) {
  const scope = gitScopeOf(current);
  return scope && entityIdOf(current) === entityId && JSON.stringify(scope) === JSON.stringify(gitScopeOf(before));
}

function captureGitDelivery(context, entityId, git, coverage, owner) {
  const scoped = whileOnBoard(context, entityId, pushFence());
  const latest = noteGitDelivery({ deviceId: context.deviceId, entityId });
  return {
    active: () => scoped.active() && latest(),
    admission: captureGitPush({ deviceId: context.deviceId, entityId, git, coverage, owner }),
  };
}

function admitGitPushes(context, items, coverage) {
  if (!lazyViewReadsEnabled(context.deviceId)) return items;
  return items.map((item) => {
    if (!item.git || item.project_source || !item.entity_id) return item;
    const entityId = String(item.entity_id);
    const owner = { address: addressOf(context, entityId, "row"),
      matches: (current, before) => sameEntityCheckout(entityId, current, before) };
    return { ...item, gitDelivery: captureGitDelivery(context, entityId, item.git, coverage, owner) };
  });
}

function admitEnvironmentPushes(context, items) {
  if (!environmentListActive(context)) return items;
  return items.map((item) => item.entity_id === BOARD_ENTITY && Array.isArray(item.state?.environments)
    ? { ...item, environmentAdmission: admitEnvironmentListWrite(context.deviceId, () => environmentListActive(context)) } : item);
}

async function applyRemainder(context, item) {
  if (item.project_source) return applyProjectSourceItem(context, item);
  const entityId = String(item.entity_id || "");
  for (const [field, apply] of APPLIERS.slice(2)) {
    if (!context.active()) return;
    if (item[field]) await apply(context, entityId, item[field]);
  }
}

async function applyItem(context, item) {
  if (item.project_source) return applyProjectSourceItem(context, item);
  const entityId = String(item.entity_id || "");
  if (!entityId) return;
  if (entityId === BOARD_ENTITY) return applyBoard(context, item.state || {}, item.environmentAdmission);
  return applyEntityBodies(context, entityId, item);
}

async function applyDeviceState(context, entityId, state, metadataContext) {
  if (!deviceScopedSyncOwns(context.deviceId)) return applyState(context, entityId, state, metadataContext);
  await enrichDeviceRuntimeState(context.deviceId, entityId, state, () => context.active() && deviceScopedSyncOwns(context.deviceId),
    { pushed: true, complete: state.kind && state.kind !== "project" });
  const held = await heldValue(context, entityId, "row");
  if (context.active() && deviceScopedSyncOwns(context.deviceId)) await writeSurfaces(context, entityId, held?.agents);
}

async function applyEntityBodies(context, entityId, item) {
  const scoped = whileOnBoard(context, entityId, pushFence());
  // Publish conversation bodies before state and expensive invalidation reads.
  if (item.thread) await applyThreadItem(scoped, entityId, item.thread);
  if (!scoped.active()) return;
  if (item.state) await applyDeviceState(scoped, entityId, item.state, context);
  if (!scoped.active()) return;
  if (item.terminals) await applyTerminals(scoped, entityId, item.terminals);
  if (Object.hasOwn(item, "gitDelivery")) await applyModernEntityGit(scoped, entityId, item.gitDelivery);
  enqueuePushRemainder(scoped, item);
}

function enqueuePushRemainder(context, item) {
  if (!context.active()) return;
  const entityId = String(item.entity_id);
  if (item.state || item.thread) deferPush(context, entityId, `roster:${entityId}`, () => refreshProjectAgents(context, null, entityId));
  const remainder = Object.fromEntries(APPLIERS.slice(2).filter(([field]) => item[field] && queuedPushField(item, field))
    .map(([field]) => [field, item[field]]));
  if (!Object.keys(remainder).length) return;
  remainder.entity_id = item.entity_id;
  context.pushCompletions?.push(queuesFor(context).background.enqueueApplied(context, [remainder], context.connectionSnapshot?.()));
}

const queuedPushField = (item, field) => field !== "terminals" && (field !== "git" || !Object.hasOwn(item, "gitDelivery"));

const sourceMatches = (source, expected) => source?.project_id === expected.project_id
  && source?.source_id === expected.source_id && source?.source_path === expected.source_path;

function registeredSource(projects, source) {
  const project = projects?.find((row) => (row.id || row.project_id) === source.project_id);
  return project?.sources?.some((row) => row.id === source.source_id && row.path === source.source_path);
}

/** The mounted subscription binds its cache address to an exact run, worktree
 * or original source. Other board and Files notices keep their normal path. */
export async function applyMountedGitChanges(items, { deviceId, entityId, scope, active, coverage }) {
  const source = scope.project_id && scope.source_id && scope.source_path ? scope : null;
  const item = items.findLast((item) => item.git && (source
    ? sourceMatches(item.project_source, source) : !item.project_source && item.entity_id === entityId));
  if (!item || !entityId || !active()) return false;
  const owner = source ? {
    address: { deviceId, entityId: "", kind: "projects" },
    matches: (projects) => bridgeCapabilities(deviceId).changes.projectSources && registeredSource(projects, source),
  } : null;
  const delivery = captureGitDelivery({ deviceId, active }, entityId, item.git, coverage, owner);
  const missing = await storeGitPush(delivery.admission, delivery.active, windowedLog);
  await refreshMissingGit({ deviceId, active: delivery.active }, entityId, missing);
  return true;
}

/** Source subscriptions are owned by their mounted panes; writes still go
 * through the shared sync layer and the source's captured directory address. */
export function applyProjectSourceChanges(items, deviceId, ownerActive = null) {
  const original = syncContext(contextFor(deviceId));
  if (!original) return Promise.resolve();
  const context = sourcePushContext(original, ownerActive);
  context.pushing = true;
  return queuesFor(context).body.enqueueApplied(context, items.filter((item) => item.project_source));
}

function sourcePushContext(context, ownerActive) {
  return ownerActive ? { ...context, ownerAdmission: true, active: () => context.active() && ownerActive() } : context;
}

function writeSourceValue(context, entityId, kind, value) {
  return writePushed(addressOf(context, entityId, kind), value, context.ownerAdmission ? context.active : null);
}

function mergePushedValue(context, address, merge) {
  const guarded = (current) => context.active() ? merge(current) : null;
  return context.ownerAdmission ? mergeCachedAtomically(address, guarded) : mergeCached(address, guarded);
}

async function applyProjectSourceItem(context, item) {
  if (!bridgeCapabilities(context.deviceId).changes.projectSources) return;
  const source = item.project_source;
  const projects = await heldValue(context, "", "projects");
  if (!registeredSource(projects, source) || !context.active()) return;
  const entityId = directoryCacheId(source);
  if (item.git) await applySourceGit(context, entityId, item.git, source);
  await applySourceTerminals(context, source, item.terminals);
}

async function applySourceTerminals(context, source, terminals) {
  if (terminals && context.active()) await writeProjectTerminalRoster(context, source, terminals.tabs || [], { pushed: true });
}

async function invalidateSourceHistory(context, entityId, status) {
  const held = await heldValue(context, entityId, "status");
  if (!held || status.status_key === held.status_key) return;
  for (const kind of ["log", "refs"]) {
    if (!context.active()) return;
    const address = addressOf(context, entityId, kind);
    notePush(address);
    await mergePushedValue(context, address, staleDiffRecord);
  }
}

async function applySourceGit(context, entityId, git, source) {
  if (git.status) await invalidateSourceHistory(context, entityId, git.status);
  if (!context.active()) return;
  for (const [kind, value] of [["status", git.status], ["unpushed", git.unpushed && unpushedRecord(git.unpushed)]]) {
    if (!context.active()) return;
    if (value) await writeSourceValue(context, entityId, kind, value);
  }
  if (!context.active()) return;
  if (git.log) {
    const address = addressOf(context, entityId, "log");
    notePush(address);
    await mergePushedValue(context, address, (current) => ({ ...windowedLog(current, git.log), stale: false }));
  }
  if (!context.active()) return;
  await applySourceDiff(context, entityId, git.diff, source);
}

async function applySourceDiff(context, entityId, diff, source) {
  if (diff) return writePushedDiff(context, entityId, diff, source);
  if (diff !== null) return;
  const address = addressOf(context, entityId, "diff");
  notePush(address);
  await mergePushedValue(context, address, staleDiffRecord);
}

/** The board item: which entities left the board, and the two lists when they
 *  moved. An entity that finished, was deleted, or was cleared away appears in
 *  `removed`, and everything it had goes at once — its data and its row. */
async function applyBoard(context, state, environmentAdmission) {
  notePushedLists(context, state);
  if (deviceScopedSyncOwns(context.deviceId)) {
    await writeEnvironmentList(context, state.environments, environmentAdmission);
    await writeUsageLimits(context.deviceId, state.usage_limits);
    await enrichDeviceRuntimeBoard(context.deviceId, state,
      () => context.active() && deviceScopedSyncOwns(context.deviceId), { pushed: true });
    // Current board invalidations normally carry only their revision. Carried
    // runtime arrays are partial observations and never need a replacement pull.
    if (Object.hasOwn(state, "revision") && !hasDeviceRuntimeCollections(state)) {
      deferPush(context, "board", "board-runtime", () => readDeviceRuntimeBoard(context, "background"));
    }
    return;
  }
  const owner = context;
  context = { ...owner, active: () => owner.active() && !deviceScopedSyncOwns(owner.deviceId) };
  const before = {};
  const previousSources = state.projects ? projectTerminalScopes(await heldValue(context, "", "projects")) : null;
  await writePushedBoard(context, state, before, environmentAdmission);
  enqueueBoardEnrichment(context, state, previousSources);
  return removedOwnerId(before, state) ? before : null;
}

function enqueueBoardEnrichment(context, state, previousSources) {
  if (state.projects && JSON.stringify(projectTerminalScopes(state.projects)) !== JSON.stringify(previousSources)) {
    deferPush(context, "board", "board-terminals", () => syncProjectTerminals(context));
  }
  if (state.workspaces) deferPush(context, "board", "board-reviews", () => readWorkspaceReviews(context, state.workspaces));
}

async function writePushedBoard(context, state, before, environmentAdmission) {
  // The harnesses out of usage there (#58): the pushed reading replaces the
  // device's record, and mounted surfaces repaint from its cache announcement.
  await writeUsageLimits(context.deviceId, state.usage_limits);
  if (!context.active()) return;
  const removed = (state.removed || []).map((entityId) => String(entityId)).filter(Boolean);
  if (removed.length) await dropRemovedRows(context, removed);
  if (!context.active()) return;
  if (state.projects) {
    await writeSessionList(context, "projects", state.projects.map((project) => stampProject(project, context.deviceId)), before);
  }
  if (!context.active()) return;
  if (state.projects) deferPush(context, "board", "board-rosters", () => refreshProjectAgents(context, state.projects));
  if (state.workspaces) {
    // A row that names its own verdict — a list a git flush re-sent, with the
    // summary that flush re-read — is the fresh word. A row that names none
    // (a list that moved because a workspace came or went) keeps the verdict
    // the cache holds rather than losing its Done until the next whole read.
    const summaries = workspaceSummaries(await heldValue(context, "", "workspaces"));
    if (!context.active()) return;
    await writeSessionList(context, "workspaces", state.workspaces.map((workspace) =>
      stampWorkspace(workspace, context.deviceId, workspace.work_summary === undefined ? summaries : [])), before,
    { clearMissingReview: true });
  }
  await writeEnvironmentList(context, state.environments, environmentAdmission);
}

function notePushedLists(context, state) {
  if (deviceScopedSyncOwns(context.deviceId)) return;
  for (const kind of ["projects", "workspaces"]) {
    if (state[kind]) notePush(addressOf(context, "", kind));
  }
}

/** A pushed list can retire an owner before the next ordered pass. Capture
 * its old ownership before replacing the lists. The push itself predates
 * that capture, so confirm with fresh reads: a newly created owner's draft
 * may already be here when an older push arrives. No drafts, no extra reads;
 * `removed` alone is only a board departure and never starts cleanup. */
async function prunePushedDrafts(context, before) {
  const drafts = await prepareDraftPrune(context.deviceId, before);
  try {
    if (!drafts.hasCandidates || !context.active()) return;
    await confirmDraftPrune(context, drafts);
  } finally {
    drafts.dispose();
  }
}

async function confirmDraftPrune(context, drafts) {
  drafts.resetOwnershipChanges();
  const fence = pushFence();
  const [board, projects, workspaces] = await askOwnershipLists(context);
  if (!board || !projects || !workspaces) return;
  await drafts.prune({ ...board, projects: projects.projects, workspaces: workspaces.workspaces },
    () => context.active() && pushFence() === fence);
}

/** The `feed` record's own collections: the board's five. The project and
 *  workspace lists ride the same item and are written whole. */
const BOARD_COLLECTIONS = FEED_COLLECTIONS.filter((field) => field !== "projects" && field !== "workspaces");

/**
 * The rows the board item says left, out of both halves of the rail.
 *
 * The rail is the `feed` record's list with each row's own record laid over it
 * (core/taskFeed.js), so a row survives until BOTH are gone. A row whose work
 * finished rides its own `state` item and is filtered by what that says; a row
 * that was DELETED — a branch removed from another machine, a workspace thrown
 * away — has no state to report and is named here and nowhere else. Dropping
 * only its data would leave the rail painting a row whose Done and Clear act
 * on something that is not there.
 *
 * The list first, then the entities under it: every write is announced and the
 * rail re-reads on the announcement, so evicting first would send it to a feed
 * that still names the row and paint it again between the two halves of its
 * own removal.
 */
async function dropRemovedRows(context, removed) {
  for (const entityId of removed) notePush(addressOf(context, entityId, "row"), { removed: true });
  const gone = new Set(removed);
  const record = await readCached(addressOf(context, "", "feed"));
  if (!context.active()) return;
  if (record) await writeCached(addressOf(context, "", "feed"), withoutEntities(record.value, gone));
  for (const entityId of removed) {
    if (!context.active()) return;
    await evictEntity(context.deviceId, entityId);
  }
}

/** One device's snapshot with those entities taken out of every collection the
 *  board fills. A row naming no entity is nobody's departure and stays. */
function withoutEntities(view, gone) {
  const pruned = { ...view };
  for (const field of BOARD_COLLECTIONS) {
    pruned[field] = (view[field] || []).filter((row) => !gone.has(entityIdOf(row)));
  }
  return pruned;
}

/** Whether a `state` item is a feed row at all.
 *
 *  A legacy task left the board, so the bridge has no row to push for one and
 *  answers with the three-field digest it always did: a lifecycle word, an
 *  agent COUNT and an attention reason. Nothing cache-first reads that, and
 *  written where a row belongs it is a work item whose agents are a number —
 *  which every reader of the record then tries to walk. */
const isFeedRow = (state) => typeof state?.kind === "string" && state.kind !== "";

/** `state`: the feed row exactly as `board.list` carries it. A row whose work
 *  is over takes the workspace's data with it — nobody is coming back to it. */
async function applyState(context, entityId, state, metadataContext = context) {
  const owner = context;
  context = { ...owner, active: () => owner.active() && !deviceScopedSyncOwns(owner.deviceId) };
  if (!isFeedRow(state)) return;
  const fence = pushFence();
  const review = state.review_summary && { projectId: state.project_id, ids: [state.review_summary.task_id] };
  if (!(await reconcileConversationGenerations(context, entityId, state.agents))) return;
  notePush(addressOf(context, entityId, "row"));
  await writeConversationRow(context, entityId, stampRow(state, context.deviceId));
  if (!context.active()) return;
  await writeSurfaces(context, entityId, state.agents);
  if (!context.active()) return;
  if (isFinishedState(state.state)) await evictWorkspaceData(context.deviceId, entityId, context.active);
  deferStateReview(metadataContext, entityId, review, fence);
}

/** Review metadata belongs to the project and survives workspace-data eviction.
 * Retain the device and board-removal fences, without recreating its roster. */
function deferStateReview(context, entityId, review, fence) {
  if (!review) return;
  const reading = { ...context, active: () => context.active() && !removedSince(addressOf(context, entityId, "row"), fence) };
  deferPush(reading, entityId, `reviews:${entityId}`, () => readReviews(reading, review.projectId, review.ids, review.ids));
}

/** `thread`: one tip per conversation, carrying the items since this
 *  subscription's last flush. */
async function applyThreadItem(context, entityId, tips) {
  for (const tip of orderedThreadTips(context, entityId, tips || [])) {
    if (!context.active()) return;
    if (lazyViewReadsEnabled(context.deviceId) && !threadReadIsVisible(context,
      addressOf(context, entityId, THREAD_RECORD_KIND, tipKey(tip)))) continue;
    await applyThreadTip(context, entityId, tip);
  }
}

/** Promote carried data for the mounted conversation, retaining the order of
 * every generation/reset tip within each conversation. */
function orderedThreadTips(context, entityId, tips) {
  const visible = visibleSyncThread(context.deviceId);
  if (visible?.entityId !== entityId) return tips;
  const selected = (tip) => Boolean(visible.conversationId) && tipKey(tip) === visible.conversationId
    || tip.agent_id === visible.agentId;
  return [...tips.filter(selected), ...tips.filter((tip) => !selected(tip))];
}

/** Which conversation a tip is about, addressed the way the record is. */
const tipKey = (tip) => tip.conversation_id || tip.agent_id || "";

/** Whether a tip says anything the record does not already hold. A
 *  conversation this cache has never held is always news. */
const tipIsNews = (tip, held) => !held || Boolean(held.repairThrough)
  || Number(tip.last_sequence || 0) > Number(held.deliveredSequence || 0)
  || threadHistoryStart(tip) > Number(held.historyStartSequence || 0);

/** Whether a tip's items carry on from where the record stands. `since_sequence`
 *  is the sequence they run from, exclusive — the cursor the subscription had
 *  when it sent them. Past this record's own cursor, the items in between went
 *  to a flush this cache did not write (the page that answered it failed), and
 *  appending would move the cursor over the hole and leave it there for good:
 *  every later read asks after the newest sequence. */
const tipRunsOnFromRecord = (tip, held) =>
  Number(tip.since_sequence || 0) <= Number(held.deliveredSequence || 0);

/** A thread tip carries the summaries changed by its message. Project agent
 * tips update only the project; workspace tips update both owning records. */
async function applySessionTip(context, entityId, tip) {
  const active = () => context.active() && !deviceScopedSyncOwns(context.deviceId);
  if (!active()) return;
  const options = {
    threadAddress: agentThreadAddress(context, entityId, { id: tip.agent_id, conversation_id: tip.conversation_id }),
    threadId: tip.thread_id, conversationId: tipKey(tip), threadGenerationRevision: tip.thread_generation_revision,
    active,
  };
  for (const [kind, id, session] of [
    ["workspaces", tip.workspace_id, tip.workspace_session],
    ["projects", tip.project_id, tip.project_session],
  ]) {
    if (!active()) return;
    if (!id) continue;
    if (options.threadGenerationRevision) notePush(addressOf(context, "", kind));
    await updateSessionSummary(addressOf(context, "", kind), kind, id, session, options);
  }
}

async function applyThreadTip(context, entityId, tip) {
  const sub = tipKey(tip);
  if (!sub) return;
  await reconcileConversationGeneration({ deviceId: context.deviceId, entityId, active: context.active,
    agent: { id: tip.agent_id, conversation_id: tip.conversation_id, thread_id: tip.thread_id, thread_generation_revision: tip.thread_generation_revision }, forceReset: tip.reset === true });
  if (!context.active()) return;
  await writeThreadTipBody(context, entityId, tip, sub);
  if (context.active()) await applySessionTip(context, entityId, tip);
}

const legacyGenerationCanAdopt = (held) => !held?.retired_thread_ids?.length
  && Number(held?.thread_generation_revision || 0) <= 1;

const canAppendThreadTip = (tip, held) => Boolean(held && tipRunsOnFromRecord(tip, held)
  && (tip.thread_id || legacyGenerationCanAdopt(held)));

const tipGenerationMismatch = (tip, held) =>
  Boolean(tip.thread_id && held?.thread_id && tip.thread_id !== held.thread_id);

async function writeThreadTipBody(context, entityId, tip, sub) {
  const address = addressOf(context, entityId, THREAD_RECORD_KIND, sub);
  const held = (await readCached(address))?.value;
  if (!context.active() || !tipIsNews(tip, held)) return;
  if (tipGenerationMismatch(tip, held)) return;
  // A burst past the push cap arrives as a tip with no items, a conversation
  // nothing is held for has nothing to append to, and a tip that starts past
  // the cursor would append over a gap. All three are one cursored page, which
  // is the read this layer would have made anyway.
  const items = canAppendThreadTip(tip, held) ? (tip.items || []) : [];
  if (!items.length) {
    // A stalled repair must not postpone an authoritative retention floor.
    if (await applyThreadHistoryTrim(context, address, tip, held)) return;
    await deferThreadCatchup(context, entityId, tip, sub, held);
    return;
  }
  // Retire old items (and their repair debt) before appending carried items,
  // inside one transaction so the floor and page publish together.
  // A cold latest-only window can have been replaced with the first
  // unread page since admission. Recheck adjacency at commit as well.
  const page = carriedThreadPage(tip, held, items);
  let gap = false;
  await mergeCachedAtomically(address, (current) => {
    if (!context.active() || tipGenerationMismatch(tip, current)) return null;
    gap = !canAppendThreadTip(tip, current);
    const trimmed = trimmedThreadTip(current, tip);
    return gap ? trimmed : threadWindow(trimmed, page, { carried: true });
  });
  if (gap) await deferThreadCatchup(context, entityId, tip, sub, held);
}

// A trim can advance independently of the item counter.
async function applyThreadHistoryTrim(context, address, tip, held) {
  if (!authoritativeTipFloor(tip, held)) return false;
  await mergeCachedAtomically(address, (current) => context.active() ? trimmedThreadTip(current, tip) : null);
  const trimmed = trimmedThreadTip(held, tip);
  return !trimmed?.repairThrough && Number(tip.last_sequence || 0) <= Number(trimmed?.deliveredSequence || 0);
}

const authoritativeTipFloor = (tip, held) =>
  !held?.thread_id || held.thread_id === tip.thread_id ? threadHistoryStart(tip) : 0;
const trimmedThreadTip = (held, tip) => authoritativeTipFloor(tip, held) ? trimThreadHistory(held, tip) : held;

const carriedThreadPage = (tip, held, items) => ({
  items, thread_total: tip.thread_total, thread_generation_revision: tip.thread_generation_revision,
  thread_id: tip.thread_id || held?.thread_id,
  ...(authoritativeTipFloor(tip, held) ? { history_start_sequence: authoritativeTipFloor(tip, held) } : {}),
});

/** An untagged post-reset counter is not coverage evidence. Probe from the
 * held cursor instead, so it cannot exhaust a newer tagged goal's budget. */
function catchupGoal(tip, held) {
  const debt = Number(held?.repairThrough || 0);
  if (tip.thread_id || legacyGenerationCanAdopt(held)) return { sequence: Math.max(Number(tip.last_sequence || 0), debt) };
  const probeFrom = Number(held?.deliveredSequence || 0);
  return { sequence: Math.max(probeFrom, debt), probeFrom };
}

async function deferThreadCatchup(context, entityId, tip, sub, held) {
  const address = addressOf(context, entityId, THREAD_RECORD_KIND, sub), fence = pushFence();
  const reading = { ...context, active: () => context.active() && !pushedSince(address, fence)
    && (!lazyViewReadsEnabled(context.deviceId) || threadReadIsVisible(context, address)) };
  if (!reading.active()) return;
  const settled = queuesFor(context).catchups.enqueue(JSON.stringify([entityId, sub]), {
    context: reading, active: reading.active, address, entityId, generation: threadGenerationKey(held),
    ...catchupGoal(tip, held),
    historyStartSequence: Math.max(Number(held?.historyStartSequence || 0), authoritativeTipFloor(tip, held)),
    agent: { id: tip.agent_id, conversation_id: tip.conversation_id, thread_id: held?.thread_id || tip.thread_id },
  }, context.connectionSnapshot?.());
  if (context.pushing) context.pushCompletions?.push(settled);
  else await settled;
}

function refreshMissingGit(context, entityId, { reads, logCovered }) {
  if (!context.active() || !reads.length) return Promise.resolve([]);
  const mounted = visibleSyncReads(context.deviceId)
    .filter(({ key }) => key.entityId === entityId && reads.includes(key.kind));
  return Promise.all(mounted.map(({ read }) => read(context.active, { gitPush: true, logCovered })));
}

async function applyModernEntityGit(context, entityId, delivery) {
  const reading = { ...context, active: delivery.active };
  const missing = await storeGitPush(delivery.admission, reading.active, windowedLog);
  // Network replies must never hold the push publication queue while a newer
  // frame for this checkout is waiting to publish.
  deferPush(reading, entityId, `git:${entityId}`, () => refreshMissingGit(reading, entityId, missing));
}

/** `git`: the shapes ride the push, so nothing is asked for them. Two things
 *  never ride one — the patch behind a commit, and a working-tree diff too big
 *  to send — and those are pulled here. */
async function applyGit(context, entityId, git) {
  if (lazyViewReadsEnabled(context.deviceId)) {
    const { active } = captureGitDelivery(context, entityId);
    return refreshMissingGit({ ...context, active }, entityId, missingGitPushData);
  }
  return applyLegacyGit(context, entityId, git);
}

async function applyLegacyGit(context, entityId, git) {
  const row = await heldValue(context, entityId, "row");
  if (!context.active()) return;
  if (git.status) await writePushed(addressOf(context, entityId, "status"), git.status);
  if (!context.active()) return;
  if (git.log) {
    await mergeCached(addressOf(context, entityId, "log"), (current) =>
      context.active() ? windowedLog(current, git.log) : null);
  }
  if (!context.active()) return;
  if (git.unpushed) await writePushed(addressOf(context, entityId, "unpushed"), unpushedRecord(git.unpushed));
  if (!context.active()) return;
  if (git.diff) await writePushedDiff(context, entityId, git.diff, row);
  if (!context.active()) return;
  await pullWhatTheGitItemCouldNotCarry(context, entityId, git, row);
  await readGitReviews(context, entityId, row);
}

async function writePushedDiff(context, entityId, diff, row) {
  const address = addressOf(context, entityId, "diff");
  notePush(address);
  await mergePushedValue(context, address, (current) => diffRecord(current, diff, row));
}

async function pullWhatTheGitItemCouldNotCarry(context, entityId, git, row) {
  const scope = gitScopeOf(row);
  if (!scope) return;
  if (git.log) {
    const log = await heldValue(context, entityId, "log");
    if (!context.active()) return;
    await syncPatches(context, entityId, scope, unpushedCommits(log), "background");
  }
  if (!context.active()) return;
  if (git.diff !== null) return;
  notePush(addressOf(context, entityId, "diff"));
  // A null diff is one the bridge had and could not send. It is only worth a
  // round trip for the workspace on screen; the rest are marked, and read it
  // when a reader opens them.
  if (subscriptions.get(context.deviceId)?.activeId === entityId) {
    // Of a bridge that answers hunks per file, the shape alone: the surface on
    // screen reads the hunks of the files the reader has open.
    const patch = bridgeCapabilities(context.deviceId).diffs?.perFile !== true;
    await pullWorkingDiff(context, entityId, row, "foreground", { patch });
    return;
  }
  await mergeCached(addressOf(context, entityId, "diff"), (current) =>
    context.active() ? staleDiffRecord(current) : null);
}

/** `files`: the root listing rides the push. The deeper ones the reader walked
 *  into are re-listed where a changed path sits in them — and all of them when
 *  the list was truncated, because a truncated list means "refetch the tree",
 *  not "these paths". */
async function applyFiles(context, entityId, files) {
  if (lazyViewReadsEnabled(context.deviceId)) return applyDirectoryHint({
    deviceId: context.deviceId, entityId, files, active: context.active,
  });
  await markFileBodiesStale(context.deviceId, entityId, normalizedDirectoryHint(files), context.active);
  if (!context.active()) return;
  return applyLegacyFiles(context, entityId, files);
}

async function applyLegacyFiles(context, entityId, files) {
  if (files.root) {
    await writePushed(
      addressOf(context, entityId, "tree", files.root.path || ""),
      { path: files.root.path || "", entries: files.root.entries || [] },
    );
  }
  if (!context.active()) return;
  const scope = gitScopeOf(await heldValue(context, entityId, "row"));
  if (!context.active() || !scope) return;
  const walked = await cachedSubKeys(context.deviceId, entityId, "tree");
  const stale = files.truncated ? walked : dirsOf(files.paths).filter((dir) => walked.includes(dir));
  await listTrees(context, entityId, scope, new Set(files.root ? stale : ["", ...stale]), "background");
  await rereadHeldFiles(context, entityId, scope, files);
}

/** A file body the reader has open — or had open recently enough for the cache
 *  to still hold it — is stale the moment a push names its path. It is the one
 *  thing a `files` item never carries, so it is read: a bounded pull of what
 *  the reader is already looking at, and never of a file nobody has opened.
 *
 *  A truncated list says "the tree moved" rather than which paths did, so
 *  every held body is re-read. A recovery pass does the same without a push:
 *  a held body says what to refresh, even when the previous reader was stood
 *  down or the tab reloaded. There are at most `RECENT_FILES` of them. */
async function rereadHeldFiles(context, entityId, scope, files = null) {
  if (lazyViewReadsEnabled(context.deviceId)) return true;
  return rereadLegacyHeldFiles(context, entityId, scope, files);
}

async function rereadLegacyHeldFiles(context, entityId, scope, files) {
  const held = await cachedSubKeys(context.deviceId, entityId, FILE_RECORD_KIND);
  if (!context.active()) return false;
  const hint = normalizedDirectoryHint(files);
  const stale = held.filter((path) => fileTouchedByHint(path, hint));
  const recovery = heldFileRecovery(context, entityId, held);
  let recovered = true;
  for (const path of stale) {
    if (!context.active()) return false;
    const refreshed = await recoverFile(context, entityId, scope, path, recovery, Boolean(files));
    recovered = refreshed && recovered;
  }
  return recovered;
}

/** Opening other files evicts old bodies. Their retry bookkeeping must follow
 *  that same bound, and an evicted path's old reader cannot recreate its debt. */
function heldFileRecovery(context, entityId, held) {
  const recovery = context.fileRecovery || fileRecoveries.get(context.deviceId);
  for (const key of recovery?.files.keys() || []) {
    const [, entity, path] = JSON.parse(key);
    if (entity === entityId && !held.includes(path)) recovery.files.delete(key);
  }
  return recovery;
}

/** Success and permanent refusal settle only this path. An unknown failure
 *  gets one retry on a later pass, then rests until a push or a new recovery.
 *  A push replaces the obligation so an older reader cannot settle it, and
 *  changes the revision so a pass cannot overlook debt reopened behind it. */
async function recoverFile(context, entityId, scope, path, recovery, pushed) {
  const key = JSON.stringify([context.deviceId, entityId, path]);
  const state = fileRecoveryState(recovery, key, pushed);
  if (state?.settled) return true;
  const outcome = await rereadFile(context, entityId, scope, path);
  if (!state) return outcome === "settled";
  if (!context.active() || fileRecoveries.get(context.deviceId) !== recovery || recovery.files.get(key) !== state) return false;
  if (outcome === "cancelled") return state.settled;
  if (outcome === "failed") state.failures += 1;
  state.settled = outcome === "settled" || state.failures >= FILE_RECOVERY_FAILURES;
  return state.settled;
}

function fileRecoveryState(recovery, key, pushed) {
  if (!recovery) return null;
  let state = recovery.files.get(key);
  if (!state || pushed) {
    state = { failures: 0, settled: false };
    recovery.files.set(key, state);
    recovery.complete = false;
    if (pushed) recovery.revision += 1;
  }
  return state;
}

async function rereadFile(context, entityId, scope, path) {
  const key = JSON.stringify([context.deviceId, entityId, path]);
  const reader = {};
  fileReads.set(key, reader);
  const reading = { ...context, active: () => context.active() && fileReads.get(key) === reader };
  try {
    return await readFileBody(reading, entityId, scope, path);
  } catch (error) {
    if (!reading.active()) return "cancelled";
    return missingFile(error) ? "settled" : "failed";
  } finally {
    if (fileReads.get(key) === reader) fileReads.delete(key);
  }
}

// Current bridges can wrap the OS's ENOENT in an internal refusal. Preserve
// that specific legacy message as well as the typed not_found code; generic
// internal/offline errors still owe a retry. Neither case deletes cached text.
const missingFile = (error) => error?.code === "not_found" || error?.error_code === "not_found"
  || /\bENOENT\b|\bNo such file or directory\b/i.test(error?.message || "");

/** Passes and pushes can read the same body concurrently. Only its newest
 *  reader may write; a different file's refresh cannot supersede this one. */
async function readFileBody(context, entityId, scope, path) {
  context = { ...context, readScope: addressOf(context, entityId, FILE_RECORD_KIND, path) };
  const record = await readCached(addressOf(context, entityId, FILE_RECORD_KIND, path));
  if (!context.active()) return "cancelled";
  const read = (useAssets) => readAndKeepFile(context, entityId, scope, path, record, useAssets);
  if (isMediaPath(path)) return read(true);
  return await retryFileVersion(() => read(true), () => read(false), context.active) ?? "cancelled";
}

async function readAndKeepFile(context, entityId, scope, path, record, useAssets) {
  const held = record?.value;
  const file = useAssets ? await freshFileAnswer(context, scope, path, held?.file)
    : await pagedOrWholeAnswer(context, scope, path);
  if (!context.active()) return "cancelled";
  // A read that answered nothing is a file that moved out from under the
  // reader, or a machine that stopped answering. The body held is the last one
  // anybody saw; a delete here would blank an open preview on a hiccup.
  if (!file) return "failed";
  // A body too large for one record is kept as pages (#95), so every answer is
  // kept: a record left over from before the change would hand the reader
  // that body on their next open, with no round trip and nothing saying so.
  await cacheFileBody({ deviceId: context.deviceId, entityId, path, file, openedAt: held?.openedAt,
    readPage: backgroundPageReader(context, scope, path, file, useAssets), still: context.active, written: recordWriteOf(record) });
  return context.active() ? "settled" : "cancelled";
}

/** One page of a held file by range, from a bridge that pages, at background
 *  priority. A read answered after a newer reader took over gives nothing, so
 *  the store gives up rather than write under it. */
const readFileRange = (context, scope, path, range) =>
  callWhileActive(context, "fs.read", { ...scope, path, range }, requestPriorityFields("background"));

function backgroundPageReader(context, scope, path, file, useAssets = true) {
  const asset = () => useAssets ? fileTextAssetPages(context.deviceId, scope, path, file, undefined, false) : null;
  if (!asset() && !filePagesReadable(context.deviceId)) return null;
  const readRpc = filePageReader(context.deviceId, (range) => readFileRange(context, scope, path, range), file?.mime);
  return async (offset, bytes) => {
    if (!context.active()) return null;
    const page = await (asset() ?? readRpc)(offset, bytes);
    return context.active() ? page : null;
  };
}

/** What the file is now. A paged record is refreshed from its first page
 *  alone (the store reads it), where the bridge can page; anything else is
 *  read whole, as it was opened. Unlike ask(), the refusal is kept, so
 *  recovery can tell a missing file apart. */
const freshFileAnswer = async (context, scope, path, heldFile) => {
  const asset = isMediaPath(path)
    ? await readFileAsset(context.deviceId, scope, path, { held: heldFile })
    : await readFileTextAsset(context.deviceId, scope, path, (range) => readFileRange(context, scope, path, range));
  return asset ?? pagedOrWholeAnswer(context, scope, path, heldFile, backgroundPageReader(context, scope, path, heldFile));
};

const pagedOrWholeAnswer = (context, scope, path, heldFile, readPage) => {
  if (heldFile?.paged && readPage) return heldFile;
  const raw = filePagesReadable(context.deviceId)
    && bridgeCapabilities(context.deviceId)?.bodies?.mediaRawPages === true
    && isMediaPath(path);
  return callWhileActive(context, "fs.read", {
    ...scope, path,
    ...(raw ? { range: { offset: 0, bytes: 1_048_576, raw: true } } : {}),
  }, requestPriorityFields("background"));
};

const applyTerminals = (context, entityId, terminals) =>
  writePushed(addressOf(context, entityId, "terminals"), { tabs: terminals.tabs || [] });

/** Discovery uses the records just written, including pushes newer than the
 * pass's list replies. One task can appear in all three collections. */
async function discoveredReviews(context, projectId) {
  const [tasks, workspaces, feed] = await Promise.all([
    readTasksRecord(context.deviceId, projectId),
    heldValue(context, "", "workspaces"),
    heldValue(context, "", "feed"),
  ]);
  const summaries = [
    ...(tasks?.tasks || []).map((task) => task.review_summary),
    ...(workspaces || []).filter((row) => row.project_id === projectId).map((row) => row.active_review),
    ...(feed?.items || []).filter((row) => row.project_id === projectId).map((row) => row.review_summary),
  ];
  return [...new Set(summaries.map((summary) => summary?.task_id).filter(Boolean))];
}

async function readReviews(context, projectId, ids = null, hinted = []) {
  if (!projectId || !context.active() || lazyViewReadsEnabled(context.deviceId)) return;
  const discoveredTaskIds = [...new Set([...await discoveredReviews(context, projectId), ...hinted])];
  if (!context.active()) return;
  await refreshCachedReviews({
    deviceId: context.deviceId, projectId, active: context.active, discoveredTaskIds,
    callRpc: (method, params) => callWhileActive(context, method, params, requestPriorityFields("background")),
  }, ids);
}

async function readWorkspaceReviews(context, workspaces) {
  const projects = new Set(workspaces.filter((row) => row.active_review).map((row) => row.project_id));
  for (const projectId of projects) {
    const ids = workspaces.filter((row) => row.project_id === projectId).map((row) => row.active_review?.task_id).filter(Boolean);
    await readReviews(context, projectId, ids, ids);
  }
}

async function readGitReviews(context, entityId, row) {
  if (!context.active()) return;
  const workspaces = await heldValue(context, "", "workspaces");
  if (!context.active()) return;
  await readWorkspaceReviews(context, (workspaces || []).filter((workspace) =>
    workspace.entity_id === entityId || (row?.workspace_id && (workspace.workspace_id || workspace.id) === row.workspace_id)));
}

/** Task invalidations carry IDs only. Read the project list first so a new
 * PR summary can discover its metadata without probing ordinary tasks. */
const applyTasks = async (context, projectId, tasks) => {
  if (!context.active() || lazyViewReadsEnabled(context.deviceId)) return;
  await Promise.all([readTasks(context, projectId), context.scopedPushRecovery]);
  if (context.active()) await readReviews(context, projectId, tasks?.truncated ? null : tasks?.task_ids || null);
};

/** One writer per kind, in the order a reader would want them applied: what
 *  the row says, what was said in it, then the surfaces under it. */
const APPLIERS = [
  ["state", applyState],
  ["thread", applyThreadItem],
  ["tasks", applyTasks],
  ["git", applyGit],
  ["files", applyFiles],
  ["terminals", applyTerminals],
];

// Derived from dispatch itself so regression fixtures must cover new kinds.
export const syncPushKinds = Object.freeze(APPLIERS.map(([kind]) => kind));

// ─── Standing up and standing down ───────────────────────────────────────────

/** Take the browser-wide sync lock, or queue for it. The holder does the whole
 *  job; every other tab reads the same database and hears the writes. Without a
 *  Locks API (jsdom, old browsers) this tab just syncs. */
function acquireLock() {
  const startedIn = lifetime;
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks) {
    takeLock();
    return;
  }
  // Queued, but not for ever: a holder that has been frozen where it stands
  // cannot do the job and cannot hand the lock back (see LOCK_WAIT_MS).
  lockWait = setTimeout(() => { if (startedIn === lifetime) takeLock(true); }, LOCK_WAIT_MS);
  locks
    .request(SYNC_LOCK, () => {
      if (startedIn !== lifetime) return;
      takeLock(true);
      return new Promise((resolve) => {
        releaseLock = resolve;
      });
    })
    .catch(() => {
      /* the lock died with the tab that held it; stopCacheSync resolves ours */
    });
}

/** A grant or bounded timeout admits this worker. The grant can arrive long
 *  after startup; a timed-out worker uses transactional cursor comparisons
 *  if the previous holder resumes. Old browsers retain their legacy pass. */
function takeLock(scopedEligible = false) {
  clearTimeout(lockWait);
  lockWait = null;
  holdingLock = true;
  scopedWriterEligible ||= scopedEligible;
  reconcileScopedSyncRuntime();
  considerDevices();
}

/** Every device that can answer, synced once per session it is on: its first
 *  greeting, and every reconnect. A new session has a gap behind it that
 *  announced nothing, so it is read whatever the last one said. */
function considerDevices() {
  if (!holdingLock) return;
  for (const [deviceId, owner] of liveChatOwners) if (!owner.owns()) {
    owner.dispose();
    liveChatOwners.delete(deviceId);
  }
  for (const context of liveContexts()) {
    if (syncedSessions.get(context.deviceId) === context.session) continue;
    syncedSessions.set(context.deviceId, context.session);
    void syncSessionOnce(context.deviceId, context.session);
  }
  updateConnectionSync();
}

/** A session is marked read before its pass runs, so two announcements in a
 *  row are one pass. A pass that did not finish takes the mark off again: a
 *  session left marked on a stalled `board.list` would spend its whole life
 *  hearing only what changed after it and never reading what it missed.
 *  Unmarked, the next thing the device announces asks again. */
async function syncSessionOnce(deviceId, session) {
  const startedIn = lifetime;
  if (await requestConnectionPass(deviceId, () => syncDevice(deviceId, "connection"))) return;
  if (startedIn === lifetime && syncedSessions.get(deviceId) === session) syncedSessions.delete(deviceId);
}

/** Coming back to the tab: everything the subscriptions could not say while it
 *  was away is whatever a pass reads, so every open device gets one. */
function catchUpOnReturn(reason) {
  syncDiagnostics.returned(reason);
  for (const { deviceId } of liveContexts()) {
    // A new visibility pass owns its wake. A follower or an already running
    // pass still has to deliver the hint now.
    const pass = passes.get(deviceId);
    if (!holdingLock || pass) {
      const wake = wakeScopedSync(deviceId).catch(() => {});
      if (holdingLock && pass) refreshRunningPass(deviceId, pass, wake);
    }
    if (holdingLock) void syncDevice(deviceId, "visibility");
  }
}

function refreshRunningPass(deviceId, pass, wake) {
  const context = syncContext(contextFor(deviceId), pass);
  if (!context?.active() || context.session !== pass.session || !lazyViewReadsEnabled(deviceId)) return;
  trackVisibleRead(context.adapter, wake);
  if (pass.visibleChat) pass.visibleChat.follow(true);
  else pass.visibleChat = startVisibleChat(context);
}

export function startCacheSync() {
  stopCacheSync();
  startScopedSyncRuntime({ ownsLock: () => scopedWriterEligible, onError: pushError,
    request: (deviceId, method, params, scope, options) => {
      const context = syncContext(contextFor(deviceId));
      const readScope = { deviceId, entityId: scope.project_id || scope.task_id, kind: "scoped-sync", sub: JSON.stringify(scope) };
      return callWhileActive(context, method, params, requestPriorityFields("foreground"), readScope, options);
    },
  });
  stopCacheWatch = subscribeCache({}, (address) => {
    if (holdingLock && address.deviceId && address.entityId) noteEntityCacheChange(address);
  });
  stopDeviceWatch = onDeviceStateChanged(considerDevices);
  stopLandingWatch = onSubscriptionHeld(subscriptionLanded);
  stopThreadWatch = subscribeThreadReaders(wakeThreadReads);
  stopVisibleReadWatch = subscribeSyncReads(() => {
    for (const pass of passes.values()) void pass.foreground?.();
  });
  stopReturnWatch = onSyncReturn(catchUpOnReturn);
  acquireLock();
}

function disposeProjectTerminalSubscriptions() {
  for (const held of projectTerminalSubscriptions.values()) {
    for (const { watcher } of held.values()) watcher.dispose();
  }
  projectTerminalSubscriptions.clear();
}

function disposeCacheWatches() {
  stopReturnWatch?.();
  stopReturnWatch = null;
  stopVisibleReadWatch?.();
  stopVisibleReadWatch = null;
  stopThreadWatch?.();
  stopThreadWatch = null;
  stopCacheWatch?.();
  stopCacheWatch = null;
}

export function stopCacheSync() {
  scopedWriterEligible = false;
  stopScopedSyncRuntime();
  if (stopDeviceWatch) stopDeviceWatch();
  stopDeviceWatch = null;
  if (stopLandingWatch) stopLandingWatch();
  stopLandingWatch = null;
  disposeCacheWatches();
  for (const owner of liveChatOwners.values()) owner.dispose();
  liveChatOwners.clear();
  for (const held of subscriptions.values()) disposeDeviceSubscription(held);
  subscriptions.clear();
  for (const queues of pushQueues.values()) { queues.body.clear(); queues.background.clear(); queues.catchups.clear(); }
  pushQueues.clear();
  disposeProjectTerminalSubscriptions();
  syncedSessions.clear();
  restoredScopes.clear();
  readingSessions.clear();
  observedReadGroups.clear();
  taskReadGenerations.clear();
  // Everything still out stands down before the fences it was held to go.
  lifetime += 1;
  backgroundStreams.clear();
  fileReads.clear();
  fileRecoveries.clear();
  diffRecoveries.clear();
  forgetPushes();
  // Whatever is still out stands down where it stands: remaining reads and
  // writes are behind `active()`, and queued follow-ups lose their turn.
  for (const turn of passes.values()) turn.superseded = true;
  passes.clear();
  connectionPassRequests.clear();
  connectionPeriods.clear();
  setConnectionSync(false);
  diagnosticDevices();
  clearTimeout(lockWait);
  lockWait = null;
  holdingLock = false;
  if (releaseLock) releaseLock();
  releaseLock = null;
}
