import { App } from "../appState.js";
import { uiAddress } from "./localUiState.js";
import { readUiRecord, writeUiRecordIfUnwritten } from "./localUiStore.js";
import { captureTaskAction } from "./taskActionDispatch.js";
import { uploadedTaskFiles } from "./taskAttachments.js";
import { isFinished } from "./trackerModel.js";

export const taskCommentDraftAddress = ({ deviceId, taskId, projectId }) => uiAddress({
  deviceId, entityId: taskId, view: "tracker-task", kind: "draft", sub: projectId,
});

export function taskCommentDraftValue(body, files) {
  const ready = uploadedTaskFiles(files.filter(({ status }) => status === "ready").map(({ descriptor }) => descriptor));
  return { body, ...(ready.length ? { files: ready } : {}) };
}

export const commentRecoveryDraft = (params, draft) => ({
  body: params.body, attachments: params.attachments || [], files: draft.files || [],
});

/** Remove files restored from a settled draft without touching local tray edits. */
export function taskCommentFileDraft() {
  let restored;
  return (state, draft, tray) => {
    if (state.sending) return;
    if (!state.files.length && draft.files?.length) {
      state.files = restored = draft.files;
      tray?.restoreDraft();
    } else if (state.files === restored && !draft.files?.length) {
      restored = undefined;
      state.files = [];
      tray?.clear({ saveDraft: false });
    }
  };
}

const sending = new Set();

// The two task composers share the draft. Keep a second press or a remount
// from sending it while its first send is still flushing or settling.
function beginTaskCommentSend(state) {
  const address = taskCommentDraftAddress(state);
  const owner = captureTaskAction(state);
  const epoch = App.accountEpoch;
  const key = JSON.stringify([epoch, address]);
  if (sending.has(key)) return null;
  sending.add(key);
  const accept = () => App.accountEpoch === epoch && owner.accept();
  return {
    address, accept,
    assertCurrent() { if (!accept()) throw new Error("This task's session changed before sending the comment."); },
    release: () => sending.delete(key),
  };
}

export async function sendTaskComment(state, { flush, deliver, sending, refresh, refused }) {
  const send = beginTaskCommentSend(state);
  if (!send) return;
  try {
    sending(true);
    await flush();
    if (!send.accept() || isFinished(state.task)) return;
    const result = await deliver(send);
    if (state.disposed || result === false) return;
    if (result?.phase === "ack") void refresh();
    else await refresh();
  } catch (error) {
    if (!state.disposed) refused(error);
  } finally {
    send.release();
    sending(false);
  }
}

const filePaths = (draft) => (draft?.files || []).map(({ descriptor }) => descriptor.path);
const sameDraft = (held, draft) => held?.body === draft.body
  && JSON.stringify(filePaths(held)) === JSON.stringify(filePaths(draft));
const alreadySubmitted = () => new Error("This comment is already being sent.");

/** Claim only the draft we captured on Send. The reply may finish after
 * another composer has opened or edited the same draft address. */
export async function prepareTaskCommentPost(send, draft, previousOperationId) {
  const { address, accept, assertCurrent } = send;
  const operationId = crypto.randomUUID();
  const record = await readUiRecord(address);
  assertCurrent();
  if (sameDraft(record?.value, draft)) {
    if ((record.value.submittedOperationId || null) !== previousOperationId) throw alreadySubmitted();
    const claimed = await writeUiRecordIfUnwritten(address, record, { ...draft, submittedOperationId: operationId }, accept);
    if (!claimed && sameDraft((await readUiRecord(address))?.value, draft)) throw alreadySubmitted();
  }

  const settle = async (value, whenUnstored) => {
    if (!accept()) return;
    const current = await readUiRecord(address);
    if (!accept()) return;
    if (current?.value?.submittedOperationId === operationId) {
      await writeUiRecordIfUnwritten(address, current, value, accept);
    } else if (!record && !current) {
      // The active composer can still clear its own draft without IndexedDB.
      await whenUnstored?.();
    }
  };
  return {
    operationId, assertCurrent,
    clear: (whenUnstored) => settle({ body: "" }, whenUnstored),
    release: () => settle(draft).catch(() => {}),
  };
}
