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
  const ready = [...readyFiles(files)];
  const descriptors = uploadedTaskFiles(ready.map(([, file]) => file.descriptor));
  return draftValue(body, descriptors.map((file, index) => ({ ...file, draftFileId: ready[index][0] })));
}

export const commentRecoveryDraft = (params, draft) => ({
  body: params.body, attachments: params.attachments || [], files: draft.files || [],
});

const localFileIds = new WeakMap();
function localFileId(file) {
  if (!localFileIds.has(file)) localFileIds.set(file, crypto.randomUUID());
  return localFileIds.get(file);
}

function readyFiles(files = []) {
  const byId = new Map();
  const occurrences = new Map();
  for (const file of files) {
    if (file.status !== "ready") continue;
    const { path } = file.descriptor;
    const occurrence = occurrences.get(path) || 0;
    occurrences.set(path, occurrence + 1);
    // Older records have only the descriptor. A fresh attachment is a new
    // tray entry even when the bridge returns the same content-addressed path.
    const id = file.draftFileId || (file.file ? localFileId(file) : JSON.stringify([path, occurrence]));
    byId.set(id, file);
  }
  return byId;
}

const identifyFiles = (files) => [...files].map(([draftFileId, file]) => ({ ...file, draftFileId }));

function remainingFiles(files, submitted) {
  const sent = readyFiles(submitted);
  const remaining = readyFiles(files);
  for (const id of sent.keys()) remaining.delete(id);
  return remaining;
}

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
  return draftValue(value.body ?? held.body, identifyFiles(files), operationId);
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
    const files = [...[...cached].map(([id, file]) => local.get(id) || file),
      ...draftState.files.filter(file => file.status !== "ready")];
    draftState.files = files;
    tray()?.replaceDraft(files);
  }, { debounceMs: 180, active: taskCommentScope(state), combine: combineDraftEdits, store: commentDraftStore });

  return {
    ...writer,
    type: body => writer.schedule({ edit: true, body }),
    files(entries) {
      const next = readyFiles(taskCommentDraftValue("", entries).files);
      const edits = [...[...known.keys()].filter(id => !next.has(id)).map(id => [id, null]),
        ...[...next].filter(([id]) => !known.has(id))];
      known = next;
      if (edits.length) writer.schedule({ edit: true, fileEdits: edits });
    },
    recording(send) {
      const { files = [] } = taskCommentDraftValue("", draftState.files);
      return {
        ...send, files,
        clearUnstoredFiles() {
          if (state.disposed) return;
          const remaining = remainingFiles(draftState.files, files);
          draftState.files = [...remaining.values(), ...draftState.files.filter(file => file.status !== "ready")];
          known = remaining;
          tray()?.replaceDraft(draftState.files);
        },
      };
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
 * files. The file entries in the request are settled independently. */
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

function settleDraft(address, active, operationId, sentFiles, applied) {
  if (!active()) return Promise.resolve(false);
  return updateUiState(address, ({ body = "", files = [], submittedOperationId } = {}) => {
    const ownsWords = operationId && submittedOperationId === operationId;
    const remaining = identifyFiles(remainingFiles(files, sentFiles));
    return draftValue(ownsWords && applied ? "" : body, remaining, ownsWords ? null : submittedOperationId);
  }, active);
}

export async function consumeTaskCommentDraft(state, operation, active) {
  const current = taskCommentScope(state);
  return settleDraft(taskCommentDraftAddress(state), () => current() && active(), operation.operationId,
    operation.draft?.files || uploadedTaskFiles(operation.draft?.attachments), true);
}

export async function prepareTaskCommentPost(send, draft, previousOperationId) {
  const operationId = crypto.randomUUID();
  await claimWords(send, draft.body, previousOperationId, operationId);
  return {
    operationId, assertCurrent: send.assertCurrent,
    async clear(whenUnstored) {
      const applied = await settleDraft(send.address, send.scopeCurrent, operationId, draft.files, true);
      if (!applied && send.scopeCurrent()) await whenUnstored?.();
    },
    release: () => settleDraft(send.address, send.scopeCurrent, operationId, [], false).catch(() => {}),
  };
}

/** A recording sends its own empty body. Its journal can take the files even
 * when the request is queued and the original tray has closed. */
export async function postTaskRecording(send, params, draft, post, queued) {
  const submission = { operationId: crypto.randomUUID(), assertCurrent: send.assertCurrent, release: async () => {} };
  const settle = async () => {
    const applied = await settleDraft(send.address, send.scopeCurrent, null, send.files, true);
    if (!applied && send.scopeCurrent()) send.clearUnstoredFiles();
  };
  try {
    const answer = await post(params, { ...draft, files: [...send.files, draft.files.at(-1)] }, submission);
    await settle();
    return answer;
  } catch (error) {
    if (queued(error)) await settle();
    throw error;
  }
}
