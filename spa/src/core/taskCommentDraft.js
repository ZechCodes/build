import { App } from "../appState.js";
import { deviceContextIdentity } from "./deviceContexts.js";
import { recordWriteOf } from "./localCache.js";
import { uiAddress, updateUiState, watchUiState } from "./localUiState.js";
import { readUiRecord, writeUiRecordIfUnwritten } from "./localUiStore.js";
import { captureTaskAction } from "./taskActionDispatch.js";
import { uploadedTaskFiles } from "./taskAttachments.js";
import { isFinished } from "./trackerModel.js";
import { applyDraftEdit, applyDraftFileEdit, combineDraftEdits, createDraftStore, draftBodyParts,
  editConversationDraft, editDraftBody, editDraftFiles } from "./draftEdits.js";
import { provenExpiredFailure } from "./writeOperationIntent.js";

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

function commentValue(held = {}, next) {
  const { bodyRanges, appliedDraftEdits } = next;
  const { submittedClaim, recordingSubmissions } = held;
  return {
    ...draftValue(next.body, next.attachments || [], held.body === next.body ? held.submittedOperationId : null),
    ...Object.fromEntries(Object.entries({ bodyRanges, appliedDraftEdits, submittedClaim, recordingSubmissions })
      .filter(([, value]) => value !== undefined)),
  };
}

const commentDraftStore = createDraftStore((held, update) => {
  const next = update({ ...held, attachments: held?.files || [] });
  return Object.hasOwn(next, "attachments") ? commentValue(held, next) : next;
});

function taskCommentScope(state) {
  const { deviceId } = state;
  const identity = deviceContextIdentity(deviceId), epoch = App.accountEpoch;
  return () => epoch === App.accountEpoch && identity === deviceContextIdentity(deviceId);
}

const ownsComment = (row, { taskId, projectId }) => row?.owner?.kind === "task-comment"
  && row.owner.taskId === taskId && row.owner.projectId === projectId;
const succeeded = row => row.state === "succeeded" || row.confirmation?.state === "succeeded" || row.outcome === "succeeded";
const refused = row => provenExpiredFailure(row) || row.state === "failed" && (row.effect || row.confirmation?.effect) === "unapplied";

function settleRecordingOutcome(row, files, { state, address, active }) {
  if (!ownsComment(row, state)) return;
  if (succeeded(row)) {
    return settleDraft(address, active, row.operationId, files, true);
  }
  if (refused(row)) {
    return settleDraft(address, active, row.operationId, [], false);
  }
}

function recordingOutcomes(state, address, active) {
  const service = state.writeOperations;
  const checking = new Set();
  let claims = {};
  const check = () => {
    if (!service || !active()) return;
    for (const [id, files] of Object.entries(claims)) {
      if (checking.has(id)) continue;
      const row = service.readOperations().find(operation => operation.operationId === id) || service.get?.(id);
      checking.add(id);
      void Promise.resolve(row).then(operation => settleRecordingOutcome(operation, files, { state, address, active }))
        .catch(() => {}).finally(() => checking.delete(id));
    }
  };
  const unsubscribe = service?.subscribe?.(check) || (() => {});
  return { observe(value) { claims = value.recordingSubmissions || {}; check(); }, dispose: unsubscribe };
}

export function watchTaskCommentDraft(state, draftState, tray, paint) {
  const address = taskCommentDraftAddress(state);
  const active = taskCommentScope(state);
  const recordings = recordingOutcomes(state, address, () => active() && !state.disposed);
  const owner = crypto.randomUUID();
  let known = [], fileEdits = [], parts = [], sequence = 0, offset = 0;
  let recordingPending = false;

  const syncFiles = (draft) => {
    recordings.observe(draft);
    const applied = draft.appliedDraftEdits?.[owner] || 0;
    fileEdits = fileEdits.filter(entry => entry.sequence > applied);
    known = fileEdits.reduce((files, entry) => applyDraftFileEdit(files, entry.edit), draft.files || []);
    const cached = readyFiles(known), local = readyFiles(draftState.files);
    const pending = Boolean(state.writeOperations && Object.keys(draft.recordingSubmissions || {}).length);
    const pendingChanged = pending !== recordingPending;
    recordingPending = pending;
    if (JSON.stringify([...local.keys()]) !== JSON.stringify([...cached.keys()])) {
      draftState.files = [...[...cached].map(([id, file]) => local.get(id) || file),
        ...draftState.files.filter(file => file.status !== "ready")];
      tray()?.replaceDraft(draftState.files);
    } else if (pendingChanged) tray()?.refresh();
  };

  const writer = watchUiState(address, (draft) => {
    if (typeof draft?.body !== "string") return;
    parts = draftBodyParts(draft);
    paint(draft);
  }, { debounceMs: 180, active, combine: combineDraftEdits, store: commentDraftStore, observe: syncFiles });
  const batch = edit => ({ edits: [{ owner, sequence: ++sequence, edit }] });
  const schedule = edit => writer.schedule(batch(edit));
  const sync = () => state.disposed ? undefined : writer.refresh();
  const capture = () => ({ ...taskCommentDraftValue(draftState.draft, draftState.files), parts });
  const editBody = (body, selection) => editDraftBody(parts, body, text => {
    const start = offset;
    offset += text.length;
    return { id: owner, start, text };
  }, selection);

  return {
    ...writer, sync,
    dispose() { recordings.dispose(); writer.dispose(); },
    recordingPending: () => recordingPending,
    capture,
    async settle(draft, accept = active) {
      await settleDraft(address, accept, crypto.randomUUID(), draft.files, true, draft.parts);
      await sync();
    },
    mark(operationId) {
      const draft = capture();
      return updateUiState(address, (held = { body: "" }) => held.body === draft.body
        ? { ...held, submittedOperationId: operationId, submittedClaim: { operationId, parts: draft.parts } } : held, active);
    },
    release: operationId => settleDraft(address, active, operationId, [], false).catch(() => {}),
    write(value) {
      const nextParts = editBody(value.body, { replace: true });
      const files = value.files || [];
      const edit = editConversationDraft({ attachments: known }, { attachments: files }, parts, nextParts);
      parts = nextParts;
      known = files;
      fileEdits.push({ sequence: sequence + 1, edit: edit.attachments });
      return writer.write(batch(edit), { includePending: true });
    },
    type(body, selection) {
      const next = editBody(body, selection);
      if (next === parts) return;
      schedule(editConversationDraft({}, {}, parts, next));
      parts = next;
    },
    files(entries) {
      const next = taskCommentDraftValue("", entries).files || [];
      const edit = editDraftFiles(known, next);
      known = next;
      if (!edit.put.length && !edit.remove.length) return;
      fileEdits.push({ sequence: sequence + 1, edit });
      schedule({ ...editConversationDraft({}, {}, [], []), attachments: edit });
    },
    recording(send) {
      const { files = [] } = taskCommentDraftValue("", draftState.files);
      return {
        ...send, files, sync,
        clearUnstoredFiles() {
          if (state.disposed) return;
          const remaining = remainingFiles(draftState.files, files);
          draftState.files = [...remaining.values(), ...draftState.files.filter(file => file.status !== "ready")];
          known = identifyFiles(remaining);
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
    address, accept, scopeCurrent, durable: Boolean(state.writeOperations),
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
async function claimWords(send, draft, previousOperationId, operationId) {
  const { address, accept, assertCurrent } = send;
  let record = await readUiRecord(address);
  while (record?.value?.body === draft.body) {
    assertCurrent();
    if ((record.value.submittedOperationId || null) !== previousOperationId) throw alreadySubmitted();
    const submittedClaim = { operationId, parts: draft.parts };
    const value = { ...record.value, submittedOperationId: operationId, submittedClaim };
    if (await writeUiRecordIfUnwritten(address, record, value, accept)) return;
    const latest = await readUiRecord(address);
    if (recordWriteOf(latest) === recordWriteOf(record)) throw alreadySubmitted();
    record = latest;
  }
}

function releaseDraftClaim(value, operationId) {
  if (value.submittedOperationId === operationId) delete value.submittedOperationId;
  if (value.submittedClaim?.operationId === operationId) delete value.submittedClaim;
  if (value.recordingSubmissions?.[operationId]) {
    const { [operationId]: settled, ...remaining } = value.recordingSubmissions;
    if (Object.keys(remaining).length) value.recordingSubmissions = remaining;
    else delete value.recordingSubmissions;
  }
  return value;
}

function claimedParts(held, operationId) {
  if (held.submittedClaim?.operationId === operationId) return held.submittedClaim.parts;
  return held.submittedOperationId === operationId ? draftBodyParts(held) : [];
}

function settleDraft(address, active, operationId, sentFiles, applied, capturedParts) {
  if (!active()) return Promise.resolve(false);
  return updateUiState(address, (held = { body: "" }) => {
    const parts = capturedParts ?? claimedParts(held, operationId);
    const edit = editConversationDraft({ attachments: sentFiles }, {}, parts, []);
    const next = applied
      ? applyDraftEdit({ ...held, attachments: held.files }, edit)
      : { ...held, attachments: held.files };
    const value = commentValue(held, { ...next, appliedDraftEdits: held.appliedDraftEdits });
    return releaseDraftClaim(value, operationId);
  }, active);
}

export async function consumeTaskCommentDraft(state, operation, active) {
  const current = taskCommentScope(state);
  return settleDraft(taskCommentDraftAddress(state), () => current() && active(), operation.operationId,
    operation.draft?.files || uploadedTaskFiles(operation.draft?.attachments), true);
}

export async function prepareTaskCommentPost(send, draft, previousOperationId) {
  const operationId = crypto.randomUUID();
  await claimWords(send, draft, previousOperationId, operationId);
  return {
    operationId, assertCurrent: send.assertCurrent,
    async clear(whenUnstored) {
      const applied = await settleDraft(send.address, send.scopeCurrent, operationId, draft.files, true, draft.parts);
      if (!applied && send.scopeCurrent()) await whenUnstored?.();
    },
    release: () => settleDraft(send.address, send.scopeCurrent, operationId, [], false).catch(() => {}),
  };
}

/** A recording sends its own empty body. Its journal can take the files even
 * when the request is queued and the original tray has closed. */
export async function postTaskRecording(send, params, draft, post) {
  const operationId = crypto.randomUUID();
  const { address, accept, scopeCurrent, files } = send;
  if (send.durable && files.length) {
    const marked = await updateUiState(address, (held = { body: "" }) => ({
      ...held, recordingSubmissions: { ...held.recordingSubmissions, [operationId]: files },
    }), accept);
    if (!marked) throw new Error("Could not save the recording’s attachment draft.");
  }
  const submission = {
    operationId, assertCurrent: send.assertCurrent,
    release: () => files.length && send.durable ? settleDraft(address, scopeCurrent, operationId, [], false).catch(() => {}) : undefined,
  };
  const answer = await post(params, { ...draft, files: [...files, draft.files.at(-1)] }, submission);
  const applied = await settleDraft(address, scopeCurrent, operationId, files, true);
  if (!applied && scopeCurrent()) send.clearUnstoredFiles();
  await send.sync();
  return answer;
}
