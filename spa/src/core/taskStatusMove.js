// Moving one task to another column from outside its board: from an Inbox row or
// by voice. It is read from the cached list, sent on its own device, and the
// device's full answer is cached, which repaints every surface.

import { captureTaskAction, dispatchTaskAction } from "./taskActionDispatch.js";
import { writeTaskStatus } from "./trackerBoardModel.js";
import { readTasksRecord } from "./trackerCache.js";

/** `send(call)` makes a task's calls as one captured action. */
export async function sendTaskAction({ deviceId, projectId, taskId, number }, callRpc, send) {
  const owner = captureTaskAction({ deviceId, projectId, taskId, callRpc, task: { id: taskId, number } });
  return send((method, params) => dispatchTaskAction(owner, method, params));
}

/** The device's answer, or nothing when the task has that status already.
 * `check(task)` can refuse the task as it is now, by throwing. An older bridge
 * reopens a closed task first. `onReopened` hears which column that left it in and
 * the task the device answered with, and can stop there by throwing. */
export async function moveCachedTask(target, status, callRpc, { check = () => {}, onReopened } = {}) {
  const { tasks = [], columns } = await readTasksRecord(target.deviceId, target.projectId) || {};
  const task = tasks.find(({ id }) => id === target.taskId);
  if (!task) throw new Error("This task is no longer on this device.");
  check(task);
  return sendTaskAction({ ...target, number: task.number }, callRpc, (call) => writeTaskStatus(call, task, status, columns, onReopened));
}
