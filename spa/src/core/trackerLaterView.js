// Queue writes through the task page's optimistic placement action. The same
// cached list drives Backlog and Later, including the rollback on refusal.
import { messageOf } from "./text.js";
import { createSubtaskActions } from "./taskSubtaskActions.js";

export function createLaterView({ deviceId, projectId, call, support, narrowed = false, onChange }) {
  const actions = createSubtaskActions({ deviceId, projectId, call });
  const pending = new Set();
  let error = "";
  let disposed = false;

  async function queue(taskId) {
    if (disposed || pending.has(taskId)) return;
    pending.add(taskId);
    error = "";
    onChange();
    try {
      await actions.place(taskId, "promote");
    } catch (reason) {
      error = `Could not queue this task. ${messageOf(reason)}`;
    } finally {
      pending.delete(taskId);
      if (!disposed) onChange();
    }
  }

  return {
    available: () => !narrowed && support().subtasks === true,
    queue,
    pending,
    get error() { return error; },
    dispose() { disposed = true; },
  };
}
