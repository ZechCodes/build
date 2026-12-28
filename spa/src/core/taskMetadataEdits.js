// Pending metadata edits live beside the canonical task. A push can advance the
// canonical record while the optimistic view continues to paint queued fields.
// The projection belongs to this browser tab, so reopening after a lost
// session starts from canonical data without replaying unconfirmed edits.
import { movedTaskFields, writeTaskStatus } from "./trackerStatusWrite.js";
import { randomToken } from "./idbRecords.js";
import { DELETE_CACHED_RECORD, mergeCachedRecordsTogether, readCanonicalCached } from "./localCache.js";
import { createTaskReadQueue } from "./serialTaskReads.js";
import { wrapTaskMutationCall } from "./taskMutationFence.js";

const tab = randomToken();
const inOrder = createTaskReadQueue();

export const taskMetadataEditsAddress = (deviceId, projectId, taskId) => ({
  deviceId, entityId: projectId, kind: "tracker-task-metadata-edits", sub: JSON.stringify([tab, taskId]),
});

function labelsAfter(labels, edit) {
  const current = labels || [];
  const key = edit.label.toLowerCase();
  const matches = (label) => label.toLowerCase() === key;
  if (!edit.present) return current.filter((label) => !matches(label));
  return current.some(matches) ? current : [...current, edit.label];
}

function valueAfter(task, edit) {
  return edit.field === "labels" ? labelsAfter(task.labels, edit) : edit.value;
}

export function projectTaskMetadata(record, edits) {
  if (!record?.task || !edits?.length) return record;
  const task = { ...record.task };
  for (const edit of edits) {
    if (edit.field === "status") Object.assign(task, movedTaskFields(edit.value));
    else task[edit.field] = valueAfter(task, edit);
  }
  return { ...record, task };
}

function appendEdit(base, address, edit, accept) {
  return mergeCachedRecordsTogether([base, address], ([record, pending]) => {
    if (!record?.value?.task || !accept()) return null;
    return [null, [...(pending?.value || []), edit]];
  });
}

function removeEdit(address, id) {
  return mergeCachedRecordsTogether([address], ([pending]) => {
    const active = pending?.value || [];
    const remaining = active.filter((edit) => edit.id !== id);
    if (remaining.length === active.length) return null;
    return [remaining.length ? remaining : DELETE_CACHED_RECORD];
  });
}

async function sendEdit({ admission, base, edit, method, owner, dispatch }) {
  if (!await admission) throw new Error("Could not save this edit to the task cache.");
  const record = await readCanonicalCached(base);
  const task = record?.value?.task;
  if (!task) throw new Error("This task is no longer in the cache.");
  if (edit.field === "status") return writeTaskStatus((verb, params) => dispatch(owner, verb, params), task, edit.value, edit.columns);
  await dispatch(owner, method, { task_id: task.id, [edit.field]: valueAfter(task, edit) });
}

export function enqueueTaskMetadataEdit({ owner, base, edit, dispatch, onFailure }) {
  const { deviceId, projectId, taskId, accept } = owner;
  const address = taskMetadataEditsAddress(deviceId, projectId, taskId);
  const method = "tasks.update";
  const pending = { ...edit, id: randomToken() };

  return wrapTaskMutationCall(deviceId, method, () => {
    // Start every projection immediately, even when its RPC has predecessors.
    const admission = appendEdit(base, address, pending, accept);
    const key = JSON.stringify([deviceId, projectId, taskId]);
    return inOrder(key, null, async () => {
      try {
        await sendEdit({ admission, base, edit, method, owner, dispatch });
        return true;
      } catch (error) {
        onFailure(error);
        return false;
      } finally {
        await removeEdit(address, pending.id);
      }
    });
  }, { projectId, taskId });
}
