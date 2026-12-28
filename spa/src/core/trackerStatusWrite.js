// Status changes shared by the task editor, Inbox and voice actions.
import { supportsClosedStatus, taskStatus } from "./trackerModel.js";

/** Legacy bridges use lifecycle verbs and keep the previous raw column. */
export async function writeTaskStatus(call, task, status, columns, onReopened) {
  if (taskStatus(task) === status) return;
  const id = { task_id: task.id };
  if (supportsClosedStatus(columns) || status !== "closed" && task.state !== "closed") {
    return call("tasks.update", { task_id: task.id, status });
  }
  if (status === "closed") {
    if (task.status === "done") throw new Error("Choose an active status before closing this task on this bridge.");
    return call("tasks.close", id);
  }
  return reopenThenMove(call, task, status, onReopened);
}

async function reopenThenMove(call, task, status, onReopened) {
  const reopened = await call("tasks.reopen", { task_id: task.id });
  const reopenedStatus = reopened?.task?.status ?? task.status;
  onReopened?.(reopenedStatus, reopened?.task);
  return reopenedStatus === status ? reopened : call("tasks.update", { task_id: task.id, status });
}

export const movedTaskFields = (status) => ({ status, state: status === "closed" ? "closed" : "open" });
