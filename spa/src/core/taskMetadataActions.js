// A task's status, priority and labels, written from wherever they are shown:
// the full task page and the chat's header (#467). The edit is in the cache
// before the bridge hears of it (core/taskMetadataEdits.js), so both faces
// draw it at once, and a refused one goes back with a message.
import { captureTaskAction } from "./taskActionDispatch.js";
import { enqueueTaskMetadataEdit } from "./taskMetadataEdits.js";
import { taskAddress } from "./trackerCache.js";
import { notifyError } from "./notify.js";
import { messageOf } from "./text.js";

/**
 * `state` is the mount's own: `deviceId`, `projectId`, `taskId`, `columns` and
 * `disposed`. `dispatch(owner, method, params)` sends one edit and settles once
 * the task has been read again.
 */
export function createTaskMetadataActions({ state, readOnly, dispatch }) {
  function write(edit, whatFailed) {
    if (readOnly()) return Promise.resolve(false);
    const owner = captureTaskAction(state);
    return enqueueTaskMetadataEdit({
      owner, base: taskAddress(owner.deviceId, owner.projectId, owner.taskId), edit, dispatch,
      onFailure: (error) => { if (!state.disposed) notifyError(whatFailed, messageOf(error)); },
    });
  }
  return {
    status: (value) => write({ field: "status", value, columns: state.columns }, "Could not move this task"),
    priority: (value) => write({ field: "priority", value }, "Could not set the priority"),
    labels: (label, present) => write({ field: "labels", label, present }, "Could not set the labels"),
  };
}
