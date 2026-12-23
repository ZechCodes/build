import { App } from "../appState.js";
import { deviceContextIdentity } from "./deviceContexts.js";
import { recordWriteOf } from "./localCache.js";
import { uiAddress, updateUiState, watchUiState } from "./localUiState.js";
import { readUiRecord, writeUiRecord, writeUiRecordIfNewer, writeUiRecordIfUnwritten } from "./localUiStore.js";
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

const readyFiles = (files = []) => new Map(files.filter(file => file.status === "ready")
  .map(file => [file.descriptor.path, file]));

function draftValue(body, files, operationId) {
  return { body, ...(files.length ? { files } : {}), ...(operationId ? { submittedOperationId: operationId } : {}) };
}

// Body edits never resave the tray they happened to see. File edits name only
// the uploads added or removed by this tray, so a late edit can't revive a sent file.
function combineDraftEdits(previous, value) {
  return { ...previous, ...value, fileEdits: [...(previous?.fileEdits || []), ...(value.fileEdits || [])] };
}

function mergeDraftEdit(held = { body: "" }, value) {
  if (!value.edit) return value;
  const files = readyFiles(held.files);
  for (const [path, file] of value.fileEdits || []) {
    if (file) files.set(path, file);
    else files.delete(path);
  }
  const operationId = value.body === undefined ? held.submittedOperationId : null;
  return draftValue(value.body ?? held.body, [...files.values()], operationId);
}

const commentDraftStore = {
  write: (address, edit, options) => writeUiRecord(address, edit, { ...options, merge: mergeDraftEdit }),
  replay: (address, edit, options) => writeUiRecordIfNewer(address, edit, { ...options, merge: mergeDraftEdit }),
  unstored: mergeDraftEdit,
};

function taskCommentScope(state) {
  const { deviceId } = state;
  const identity = deviceContextIdentity(deviceId), epoch = App.accountEpoch;
  return () => epoch === App.accountEpoch && identity === deviceContextIdentity(deviceId);
}

export function watchTaskCommentDraft(state, draftState, tray, paint) {
  let known = new Map();
  const writer = watchUiState(taskCommentDraftAddress(state), (draft) => {
    if (typeof draft?.body !== "string") return;
    const cached = readyFiles(draft.files);
    const local = readyFiles(draftState.files);
    known = cached;
    paint(draft);
    if (JSON.stringify([...local.keys()]) === JSON.stringify([...cached.keys()])) return;
    const files = [...[...cached].map(([path, file]) => local.get(path) || file),
      ...draftState.files.filter(file => file.status !== "ready")];
    draftState.files = files;
    tray()?.replaceDraft(files);
  }, { debounceMs: 180, active: taskCommentScope(state), combine: combineDraftEdits, store: commentDraftStore });

  return {
    ...writer,
    type: body => writer.schedule({ edit: true, body }),
    files(entries) {
      const next = readyFiles(taskCommentDraftValue("", entries).files);
      const edits = [...[...known.keys()].filter(path => !next.has(path)).map(path => [path, null]),
        ...[...next].filter(([path]) => !known.has(path))];
      known = next;
      if (edits.length) writer.schedule({ edit: true, fileEdits: edits });
    },
  };
}

const sending = new Set();

// The two task composers share the draft. Keep a second press or a remount
// from sending it while its first send is still flushing or settling.
function beginTaskCommentSend(state) {
  const address = taskCommentDraftAddress(state);
  const owner = captureTaskAction(state);
  const scopeCurrent = taskCommentScope(state);
  const key = JSON.stringify([App.accountEpoch, address]);
  if (sending.has(key)) return null;
  sending.add(key);
  const accept = () => scopeCurrent() && owner.accept();
  return {
    address, accept, scopeCurrent,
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

const alreadySubmitted = () => new Error("This comment is already being sent.");

/** Claim the words captured on Send, even if another tray has changed its
 * files. The files in the request are settled independently by path. */
async function claimWords(send, body, previousOperationId, operationId) {
  const { address, accept, assertCurrent } = send;
  let record = await readUiRecord(address);
  while (record?.value?.body === body) {
    assertCurrent();
    if ((record.value.submittedOperationId || null) !== previousOperationId) throw alreadySubmitted();
    const value = { ...record.value, submittedOperationId: operationId };
    if (await writeUiRecordIfUnwritten(address, record, value, accept)) return;
    const latest = await readUiRecord(address);
    if (recordWriteOf(latest) === recordWriteOf(record)) throw alreadySubmitted();
    record = latest;
  }
}

function settleDraft(address, active, operationId, attachments, applied) {
  if (!active()) return Promise.resolve(false);
  const sentPaths = new Set(attachments.map(({ path }) => path));
  return updateUiState(address, ({ body = "", files = [], submittedOperationId } = {}) => {
    const ownsWords = operationId && submittedOperationId === operationId;
    const remaining = files.filter(file => !sentPaths.has(file.descriptor.path));
    return draftValue(ownsWords && applied ? "" : body, remaining, ownsWords ? null : submittedOperationId);
  }, active);
}

export async function consumeTaskCommentDraft(state, operation, active) {
  const current = taskCommentScope(state);
  return settleDraft(taskCommentDraftAddress(state), () => current() && active(), operation.operationId,
    operation.draft?.attachments || [], true);
}

export async function prepareTaskCommentPost(send, draft, previousOperationId) {
  const operationId = crypto.randomUUID();
  await claimWords(send, draft.body, previousOperationId, operationId);
  return {
    operationId, assertCurrent: send.assertCurrent,
    async clear(whenUnstored) {
      const applied = await settleDraft(send.address, send.scopeCurrent, operationId,
        (draft.files || []).map(({ descriptor }) => descriptor), true);
      if (!applied && send.scopeCurrent()) await whenUnstored?.();
    },
    release: () => settleDraft(send.address, send.scopeCurrent, operationId, [], false).catch(() => {}),
  };
}

/** A recording sends its own empty body. Its journal can take the files even
 * when the request is queued and the original tray has closed. */
export async function postTaskRecording(send, params, draft, post, queued) {
  const submission = { operationId: crypto.randomUUID(), assertCurrent: send.assertCurrent, release: async () => {} };
  try {
    const answer = await post(params, draft, submission);
    await settleDraft(send.address, send.scopeCurrent, null, params.attachments, true);
    return answer;
  } catch (error) {
    if (queued(error)) await settleDraft(send.address, send.scopeCurrent, null, params.attachments, true);
    throw error;
  }
}
