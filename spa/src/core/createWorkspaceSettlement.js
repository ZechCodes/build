// What a creation form opens from. A succeeded creation is finished with, so
// its kept result and any draft naming it are cleared here, before a form
// mounts. Every other kept attempt is still offered with its recovery actions.
import { readCreateWorkspaceTargets, consumeCreateWorkspaceAttempt } from './createWorkspaceTargets.js';
import { readUiRecord, deleteUiDraftsIfUnwritten } from './localUiStore.js';
import { deviceWriteOperations } from './writeOperationRuntime.js';

const succeeded = row => row.state === 'succeeded';
const deleteRecord = (address,record) => deleteUiDraftsIfUnwritten([{address,record}],()=>true);

export async function deleteCreationDraft(address) {
  const record=await readUiRecord(address);
  if(record) await deleteRecord(address,record);
}

/** A draft can name a result cleared from another form's address. An attempt
 * this browser cannot find is not known to be over, so its draft stays. */
async function draftIsSettled(draft) {
  if(!draft?.operationId || !draft.target)return false;
  const row=await deviceWriteOperations(draft.target.deviceId)?.get(draft.operationId);
  return Boolean(row) && (row.dismissed === true || succeeded(row));
}

export async function readCreationOpening(address) {
  const [snapshot,record]=await Promise.all([readCreateWorkspaceTargets(),readUiRecord(address)]);
  const attempts=snapshot.attempts || [];
  const draftSettled=await draftIsSettled(record?.value);
  // A result that could not be cleared is left out all the same, and is
  // cleared on a later opening.
  await Promise.allSettled([
    ...attempts.filter(succeeded).map(row=>consumeCreateWorkspaceAttempt(row.draft.target.deviceId,row.operationId)),
    ...(draftSettled ? [deleteRecord(address,record)]:[]),
  ]);
  return {snapshot:{...snapshot,attempts:attempts.filter(row=>!succeeded(row))},savedDraft:draftSettled ? undefined:record?.value};
}

/** Closing a Done sheet. A form opened since may have saved a newer draft, and
 * anything storage refuses here is cleared by the next opening. */
export async function finishCreation(address,deviceId,operationId) {
  try {
    await consumeCreateWorkspaceAttempt(deviceId,operationId);
    const record=await readUiRecord(address);
    if(record?.value?.operationId === operationId)await deleteRecord(address,record);
  } catch { /* The sheet is already closed; the next opening tries again. */ }
}
