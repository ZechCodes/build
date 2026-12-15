// A task's detail, read once because the reader asked (#1666).
//
// Mark all read needs the bridge's timeline cursor for every unread task, and
// a watched task nobody has opened may have no cached detail: under lazy sync
// the watched-task follower reads none. This is the read a retry waits for.
// It mounts nothing and registers no sync scope, so it cannot crowd an open
// view out of the scope registry; a task that is open is already kept current
// by its own scoped sync, which is woken rather than read beside. The answer
// goes through the cache's ordinary detail write, under the same owner fence
// as the project feed's reads (core/trackerTaskDetailsFeed.js).

import { contextFor, deviceContextIdentity } from "./deviceContexts.js";
import { deviceSession } from "./deviceReconnect.js";
import { deviceCall } from "./inboxDevices.js";
import { matchesTaskRecord } from "./trackerTimeline.js";
import { taskSyncScope } from "./scopedSyncRegistry.js";
import { scopedSyncOwns, wakeScopedSync } from "./scopedSyncRuntime.js";
import { captureTaskContentRead } from "./taskContentAuthority.js";
import { requestTaskDetail, taskDetailRecord } from "./taskTimelinePages.js";
import { captureTaskDetailRead, taskAddress, writeTaskRecord } from "./trackerCache.js";

/** As many at once as a project's own detail feed asks its machine for. */
const MAX_READS = 4;

/** Whether the machine that was asked is still the one that would answer. */
function standing(deviceId) {
  const context = contextFor(deviceId), identity = deviceContextIdentity(deviceId), session = deviceSession(deviceId);
  return () => contextFor(deviceId) === context && deviceContextIdentity(deviceId) === identity
    && deviceSession(deviceId) === session && (!context || context.active());
}

async function readTaskDetail({ deviceId, projectId, taskId }) {
  const scope = taskSyncScope(taskId);
  if (scopedSyncOwns(deviceId, scope)) {
    await wakeScopedSync(deviceId, (candidate) => candidate.kind === "task" && candidate.task_id === taskId);
    return;
  }
  const stands = standing(deviceId);
  const active = () => stands() && !scopedSyncOwns(deviceId, scope);
  const [detailBasis, contentRead] = await Promise.all([
    captureTaskDetailRead(deviceId, projectId, taskId),
    captureTaskContentRead(taskAddress(deviceId, projectId, taskId), { revalidate: "full" }),
  ]);
  const request = await requestTaskDetail({ deviceId, taskId, callRpc: deviceCall(deviceId), active });
  if (!request?.accept() || !matchesTaskRecord(request.answer, { taskId, projectId })) return;
  await writeTaskRecord(deviceId, projectId, taskId, taskDetailRecord(request.answer), {
    detailBasis, contentRead, accept: request.accept,
  });
}

/** Run at most `limit` pieces of work at once; the rest wait their turn. */
function createTurns(limit) {
  const waiting = [];
  let free = limit;
  const enter = () => new Promise((resolve) => {
    if (free > 0) { free -= 1; resolve(); } else waiting.push(resolve);
  });
  const leave = () => {
    const next = waiting.shift();
    if (next) next(); else free += 1;
  };
  return async (work) => {
    await enter();
    try { return await work(); } finally { leave(); }
  };
}

/**
 * `refresh(row)` resolves once the task row's detail has been read into the
 * cache, or its own sync woken, and rejects when its machine refuses. Asking
 * again while a read is out joins that read.
 */
export function createInboxTaskDetailDemand({ limit = MAX_READS } = {}) {
  const reading = new Map(); // task address -> the read in flight
  const inTurn = createTurns(limit);

  function refresh(row) {
    const key = JSON.stringify([row.deviceId, row.projectId, row.taskId]);
    const out = reading.get(key);
    if (out) return out;
    const read = inTurn(() => readTaskDetail(row)).finally(() => reading.delete(key));
    reading.set(key, read);
    return read;
  }

  return { refresh };
}
