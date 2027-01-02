// The task conversation's reads (#1665, under #1661).
//
// The chat is a second face on the record the full task page keeps
// (core/trackerTaskPage.js), so it reads the way that page does and writes
// where that page writes: `tasks.get` under the visit that asked, into the
// task's cache record, and the chat's own cache subscription paints what
// landed. Nothing here hands an answer to a renderer.
//
// The same fences apply, because both faces can be open on one task:
//   - a durable task scope owns the record when the engine carries one, and a
//     read here only wakes it;
//   - a read asked for while one is out runs once after it (trailingRead);
//   - a read that lost to a write still in flight is taken again when that
//     write settles (core/taskMutationFence.js);
//   - a read the wire dropped waits for the machine and says nothing while a
//     copy is on screen (core/transientRead.js).

import { messageOf } from "./text.js";
import { notifyError } from "./notify.js";
import { watchChanges } from "./changeEvents.js";
import { tasksPushKinds } from "./trackerPush.js";
import { captureTaskDetailRead, taskAddress, writeTaskRecord } from "./trackerCache.js";
import { createReadRetry } from "./transientRead.js";
import { deviceSession, deviceWatch } from "./deviceReconnect.js";
import { trailingRead } from "./trailingRead.js";
import { registerScopedSync, taskSyncScope } from "./scopedSyncRegistry.js";
import { scopedSyncOwns, wakeScopedSync } from "./scopedSyncRuntime.js";
import { subscribeTaskMutations, taskMutationsPendingFor } from "./taskMutationFence.js";
import { captureTaskContentRead } from "./taskContentAuthority.js";
import { createTaskBodyWrites } from "./taskBodyWrites.js";
import { isTaskTimelineCursorFence, prependTaskTimeline, renewTaskTimelineCursor, requestTaskDetail, taskDetailRecord } from "./taskTimelinePages.js";
import { captureTaskAction, namesTask, refreshPushedTask } from "./taskActionDispatch.js";

/** A read that lost to a write in flight, taken again once this task has no
 *  write pending. */
function deferredReads(state, read) {
  let deferred = null;
  const recover = () => {
    const owner = deferred;
    if (!owner) return;
    if (state.disposed || !owner.accept()) { deferred = null; return; }
    if (taskMutationsPendingFor({ deviceId: state.deviceId, projectId: state.projectId }, state.taskId)) return;
    deferred = null;
    void read();
  };
  const settledHere = (event) => event.task?.projectId === state.projectId && event.task.taskId === state.taskId
    && event.phase === "settled" && event.task.pending === 0;
  const stop = subscribeTaskMutations(state.deviceId, (event) => {
    if (event.phase === "retired" || event.phase === "session") deferred = null;
    else if (settledHere(event)) recover();
  });
  return {
    defer(owner) {
      if (state.disposed || !owner.accept()) return;
      deferred = owner;
      recover(); // settlement can land before the writer's observer does
    },
    dispose() {
      deferred = null;
      stop();
    },
  };
}

/**
 * `state` is the mount's own: `deviceId`, `projectId`, `taskId`, `callRpc`,
 * `task` (what is painted) and `disposed`. `host` is where the quiet "last
 * read" note goes while the machine is away.
 */
export function createTaskChatReads(state, { host }) {
  const address = taskAddress(state.deviceId, state.projectId, state.taskId);
  const scope = taskSyncScope(state.taskId);
  const durable = () => scopedSyncOwns(state.deviceId, scope);
  const active = (owner) => () => !state.disposed && owner.accept();
  const bodyWrites = createTaskBodyWrites({
    deviceId: state.deviceId, projectId: state.projectId, taskId: state.taskId,
    call: (...args) => state.callRpc(...args), refresh: () => refresh(), onPending: () => {}, onFailure: () => {},
  });
  const retry = createReadRetry({
    host, watch: deviceWatch(state.deviceId), retry: () => void refresh(), hasContent: () => Boolean(state.task),
  });
  let lastOwner = null;

  async function pull(owner) {
    const [bodyBasis, detailBasis, contentRead] = await Promise.all([
      bodyWrites.readBasis(), captureTaskDetailRead(state.deviceId, state.projectId, state.taskId),
      captureTaskContentRead(address, { revalidate: "full" }),
    ]);
    if (!active(owner)()) return;
    const request = await requestTaskDetail({ ...owner, active: active(owner) });
    if (!request?.accept()) return;
    // The pull is a writer. The chat's cache subscription reads and paints.
    await writeTaskRecord(state.deviceId, state.projectId, state.taskId, taskDetailRecord(request.answer), {
      accept: (held) => request.accept() && bodyWrites.acceptsRead(bodyBasis, held) && !durable(),
      detailBasis, contentRead, onOrdinaryDeferred: () => deferred.defer(owner),
    });
  }

  async function readTask() {
    if (state.disposed) return;
    if (durable()) {
      await wakeScopedSync(state.deviceId, (held) => held.kind === "task" && held.task_id === state.taskId);
      return;
    }
    const owner = captureTaskAction(state);
    if (!owner.accept()) return;
    lastOwner = owner;
    try {
      await pull(owner);
    } catch (error) {
      if (state.disposed || retry.failed(error)) return;
      notifyError("Could not read this task", messageOf(error));
    }
  }

  const taskReads = trailingRead(readTask, { generationOf: () => deviceSession(state.deviceId) });
  const refresh = () => taskReads();
  const deferred = deferredReads(state, refresh);

  async function olderPage(before, owner) {
    const [detailBasis, contentRead] = await Promise.all([
      captureTaskDetailRead(owner.deviceId, owner.projectId, owner.taskId),
      captureTaskContentRead(address, { revalidate: "full" }),
    ]);
    const request = await requestTaskDetail({ ...owner, before, active: active(owner) });
    if (!request?.accept()) return false;
    if (!request.legacy) return prependTaskTimeline(address, before, request.answer, request.accept);
    return writeTaskRecord(owner.deviceId, owner.projectId, owner.taskId, taskDetailRecord(request.answer), {
      detailBasis, contentRead, accept: request.accept,
    });
  }

  async function olderFailure(error, quiet, before, owner) {
    if (state.disposed || !owner.accept()) return false;
    if (isTaskTimelineCursorFence(error)) {
      try {
        const renewed = await renewTaskTimelineCursor(address, before, { ...owner, active: active(owner) });
        if (!renewed) return false;
        return renewed.cursor ? await olderPage(renewed.cursor, owner) : true;
      } catch (retryError) {
        if (isTaskTimelineCursorFence(retryError)) return false;
        error = retryError;
      }
    }
    if (!quiet) notifyError("Could not load earlier messages", messageOf(error));
    return false;
  }

  let olderRead = null;
  let olderQuiet = false;
  /** One page of history before `cursor`, written to the record. Answers
   *  whether anything was written; the caller repaints from the cache. */
  function readOlder(cursor, { quiet = false } = {}) {
    // Someone who asked shares a quiet read, and is told if it fails.
    if (olderRead) {
      olderQuiet &&= quiet;
      return olderRead;
    }
    if (state.disposed || !cursor) return Promise.resolve(false);
    olderQuiet = quiet;
    const owner = captureTaskAction(state);
    olderRead = olderPage(cursor, owner).then(Boolean, (error) => olderFailure(error, olderQuiet, cursor, owner))
      .finally(() => { olderRead = null; });
    return olderRead;
  }

  const releaseScope = registerScopedSync({ deviceId: state.deviceId, projectId: state.projectId, scope });
  // No timer. An item that names this task re-reads it; the sync pass behind
  // the subscription (core/cacheSync.js) is the rest of the safety net.
  const watcher = watchChanges({
    refresh: () => void refresh(),
    entity: state.projectId,
    deviceId: state.deviceId,
    kinds: () => tasksPushKinds(state.deviceId, { comments: true }),
    mode: "realtime",
    onChanges: (items) => { if (namesTask(items, state.taskId)) void refreshPushedTask(state, items, refresh); },
  });

  return {
    refresh,
    /** The mount's first read, unless one this visit owns is already out. */
    refreshForMount: () => (state.disposed || lastOwner?.accept() ? undefined : refresh()),
    readOlder,
    /** A cached copy was painted: it is as old as its stamp, not as now. */
    seen: (at) => retry.seen(at),
    succeeded: () => retry.succeeded(),
    dispose() {
      releaseScope();
      watcher.dispose();
      deferred.dispose();
      bodyWrites.dispose();
      retry.dispose();
    },
  };
}
