// What a surface showing one task sends about it, and whose answer it keeps.
//
// The task page and task chat share authority checks for read marks,
// dismissals and comments, even when the task is open in both panes.

import { taskSyncScope } from "./scopedSyncRegistry.js";
import { scopedSyncOwns, wakeScopedSync } from "./scopedSyncRuntime.js";
import { deviceSession } from "./deviceReconnect.js";
import { awaitingFirstAnswer, contextFor, deviceContextIdentity, onDeviceStateChanged } from "./deviceContexts.js";
import { advanceTaskReadThrough, taskAddress } from "./trackerCache.js";
import { cacheTaskWaitingOnResponse } from "./taskWaitingOnCache.js";
import { captureTaskContentRead } from "./taskContentAuthority.js";

/** Whether one flush of `tasks` items says anything about this task. */
export const namesTask = (items, taskId) =>
  (items || []).some((item) => item.tasks && (item.tasks.truncated || (item.tasks.task_ids || []).includes(taskId)));

// An addressed overflow may reach this view alone. Ask the lock holder
// for a fresh snapshot even if the task cursor has not advanced.
export function refreshPushedTask({ deviceId, taskId }, items, refresh) {
  if (items.some((item) => item.tasks?.truncated) && scopedSyncOwns(deviceId, taskSyncScope(taskId))) {
    return wakeScopedSync(deviceId, (scope) => scope.kind === "task" && scope.task_id === taskId, [taskId]);
  }
  return refresh();
}

export const DISMISS_TASK_ASK = "tasks.dismiss_ask";

function taskOwner(state) {
  const { deviceId, projectId, taskId, callRpc } = state;
  return { deviceId, projectId, taskId, callRpc, number: state.task?.number,
    context: contextFor(deviceId), identity: deviceContextIdentity(deviceId), session: deviceSession(deviceId) };
}

export function captureTaskAction(state) {
  const captured = taskOwner(state);
  return { ...captured, accept: () => ownsTaskAction(state, captured) };
}

/** A cached task can take a reply before its device has a session. Bind that
 * first session at adoption, even during draft flush. A failed opening also
 * ends the wait so the normal refusal can return the draft. Never follow a
 * replacement session or context. */
export function captureTaskCommentAction(state) {
  const owner = taskOwner(state);
  const { context } = owner;
  const accept = () => ownsTaskAction(state, owner);
  if (!context?.offline || !awaitingFirstAnswer(context)) return { accept };
  const ready = Promise.withResolvers();
  const stop = onDeviceStateChanged(() => {
    if (context.active() && awaitingFirstAnswer(context)) return;
    stop();
    owner.session = context.session;
    ready.resolve();
  });
  return { accept, ready: ready.promise, stop };
}

const ownsTaskAction = (state, owner) => sameTaskVisit(state, owner) && currentTaskOwner(owner);
const sameTaskVisit = (state, captured) => state.deviceId === captured.deviceId && state.projectId === captured.projectId
  && state.taskId === captured.taskId && state.callRpc === captured.callRpc;
const currentTaskOwner = ({ deviceId, context, identity, session }) => contextFor(deviceId) === context
  && deviceContextIdentity(deviceId) === identity && deviceSession(deviceId) === session
  && (!context || context.active());

export function matchingTaskAction(task, authority) {
  if (task?.id !== authority.taskId || task.project_id !== authority.projectId || task.number !== authority.number) {
    throw new Error("Expected a matching full task action response");
  }
}

const compactReadAnswer = (through, answer) => through !== undefined
  && (!Object.hasOwn(answer || {}, "task") || exactCompactReadTask(answer.task, through));
const exactCompactReadTask = (task, through) => Boolean(task) && Object.keys(task).length === 1
  && task.read_through === through;

/** Acknowledged effects belong to their captured owner even after the page
 * leaves. Rendering disposal does not revoke account/device/session authority. */
export async function dispatchTaskAction(authority, method, params, readThrough) {
  const contentRead = await captureTaskContentRead(taskAddress(authority.deviceId, authority.projectId, authority.taskId), { revalidate: "full" });
  const issuedRead = contentRead.readOrder;
  if (!authority.accept()) throw new Error("This task's session changed before sending the action.");
  const answer = await authority.callRpc(method, params);
  if (!authority.accept()) throw new Error("This task's session changed while the action was running.");
  const action = taskActionAnswer(method, params, answer);
  if (compactReadAnswer(readThrough, answer)) {
    await advanceTaskReadThrough(authority.deviceId, authority.projectId, authority.taskId, readThrough,
      { accept: authority.accept, issuedRead });
    return answer;
  }
  if (action) {
    matchingTaskAction(action.task, authority);
    await cacheTaskWaitingOnResponse(authority.deviceId, authority.projectId, action, {
      accept: authority.accept, issuedRead, contentRead,
      readAcknowledgment: readThrough !== undefined && typeof action.task.watched === "boolean",
    });
  }
  return answer;
}

function taskActionAnswer(method, params, answer) {
  if (method !== DISMISS_TASK_ASK) return answer && Object.hasOwn(answer, "task") ? { task: answer.task } : null;
  if (answer?.comment_id !== params.comment_id || !answer?.task) throw new Error("Expected a matching dismissed task ask.");
  return { task: answer.task, dismissedAsk: answer.comment_id };
}
