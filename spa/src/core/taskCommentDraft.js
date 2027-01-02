import { App } from "../appState.js";
import { deviceContextIdentity } from "./deviceContexts.js";
import { recordWriteOf } from "./localCache.js";
import { uiAddress, updateUiState, watchUiState } from "./localUiState.js";
import { readUiRecord, writeUiRecordIfUnwritten } from "./localUiStore.js";
import { captureTaskAction } from "./taskActionDispatch.js";
import { uploadedTaskFiles } from "./taskAttachments.js";
import { isFinished } from "./trackerModel.js";
import { applyDraftEdit, applyDraftFileEdit, combineDraftEdits, createDraftStore, draftBodyParts,
  editConversationDraft, editDraftBody, editDraftFiles, withDraftParts, withoutDraftParts } from "./draftEdits.js";
import { taskCommentOutbox } from "./taskCommentOutbox.js";
import { provenExpiredFailure } from "./writeOperationIntent.js";

export const taskCommentDraftAddress = ({ deviceId, taskId, projectId }) => uiAddress({
  deviceId, entityId: taskId, view: "tracker-task", kind: "draft", sub: projectId,
});

export function taskCommentDraftValue(body, files) {
  const ready = [...readyFiles(files)];
  const descriptors = uploadedTaskFiles(ready.map(([, file]) => file.descriptor));
  return draftValue(body, descriptors.map((file, index) => ({ ...file, draftFileId: ready[index][0] })));
}

export const commentReplyParams = reply => reply ? { reply_to: reply.message_id } : {};
const withReply = reply => reply ? { reply } : {};

export const commentRecoveryDraft = (params, draft) => ({
  body: params.body, attachments: params.attachments || [], files: draft.files || [], ...withReply(draft.reply),
});

const draftText = parts => parts.map(part => part.text).join("");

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
    ...withReply(next.reply),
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
const dismissedUnknown = row => row.dismissed && (row.unresolved || row.state === "outcome_unknown" || row.state === "result_expired");

function settleRecordingOutcome(row, files, { state, address, active }) {
  if (!ownsComment(row, state)) return;
  if (succeeded(row)) {
    return settleDraft(address, active, row.operationId, files, true);
  }
  if (refused(row) || dismissedUnknown(row)) {
    return settleDraft(address, active, row.operationId, [], false);
  }
}

const admittingRecordings = new Set();
const recordingLock = (address, id) => `build-task-recording:${JSON.stringify([address, id])}`;

async function checkRecordingClaim(id, files, scope) {
  const { service, state, address, active } = scope;
  await service.ready;
  const row = await (service.get?.(id) ?? service.readOperations().find(operation => operation.operationId === id));
  if (row) return settleRecordingOutcome(row, files, scope);
  if (!service.get || !active()) return;
  const name = recordingLock(address, id);
  if (admittingRecordings.has(name)) return;
  // Admission holds this lock from the draft write through queue submission.
  // A different tab can prove absence only after that handoff has ended.
  const releaseIfAbsent = async () => {
    const current = await service.get(id);
    if (current) return settleRecordingOutcome(current, files, { state, address, active });
    return settleDraft(address, active, id, [], false);
  };
  if (globalThis.navigator?.locks) return navigator.locks.request(name, releaseIfAbsent);
  return releaseIfAbsent();
}

function recordingOutcomes(state, address, active) {
  const service = state.writeOperations;
  const checking = new Set();
  const settling = new Set();
  let claims = {};
  const check = () => {
    if (!service || !active()) return;
    for (const [id, files] of Object.entries(claims)) {
      const row = service.readOperations().find(operation => operation.operationId === id);
      if (row && (succeeded(row) || refused(row) || dismissedUnknown(row))) {
        if (settling.has(id)) continue;
        settling.add(id);
        void Promise.resolve(settleRecordingOutcome(row, files, { state, address, active }))
          .catch(() => {}).finally(() => settling.delete(id));
        continue;
      }
      if (checking.has(id)) continue;
      checking.add(id);
      void checkRecordingClaim(id, files, { service, state, address, active })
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
  const outbox = taskCommentOutbox(state);
  const owner = crypto.randomUUID();
  let known = [], fileEdits = [], parts = [], sequence = 0, offset = 0;
  let claims = {};
  const availableFiles = () => [...remainingFiles(draftState.files, Object.values(claims).flat()).values()];

  const syncFiles = (draft) => {
    const changedClaims = JSON.stringify(claims) !== JSON.stringify(draft.recordingSubmissions || {});
    claims = draft.recordingSubmissions || {};
    recordings.observe(draft);
    const applied = draft.appliedDraftEdits?.[owner] || 0;
    fileEdits = fileEdits.filter(entry => entry.sequence > applied);
    const saved = fileEdits.reduce((files, entry) => applyDraftFileEdit(files, entry.edit), draft.files || []);
    known = [...remainingFiles(saved, outbox.held().files).values()];
    if (!showFiles() && changedClaims) tray()?.refresh();
  };

  /** Bring the tray to the known files. Answers whether it had to change. */
  function showFiles() {
    const cached = readyFiles(known), local = readyFiles(draftState.files);
    if (JSON.stringify([...local.keys()]) === JSON.stringify([...cached.keys()])) return false;
    draftState.files = [...[...cached].map(([id, file]) => local.get(id) || file),
      ...draftState.files.filter(file => file.status !== "ready")];
    tray()?.replaceDraft(draftState.files);
    return true;
  }

  // What a send took is still in the saved draft until its write is admitted.
  // No box shows it meanwhile, and what is typed there is edited around it.
  let reply = null;
  const show = (draft) => paint({ ...draft, reply, body: draftText(parts),
    submittedOperationId: outbox.holds(draft.submittedOperationId) ? null : draft.submittedOperationId });

  const writer = watchUiState(address, (draft) => {
    if (typeof draft?.body !== "string") return;
    reply = outbox.holdsReply(draft.reply) ? null : draft.reply || null;
    parts = withoutDraftParts(draftBodyParts(draft), outbox.held().parts);
    show(draft);
  }, { debounceMs: 180, active, combine: combineDraftEdits, store: commentDraftStore, observe: syncFiles });
  function takeReply(returned) {
    if (outbox.holdsReply(reply)) reply = null;
    if (returned?.reply && !reply) reply = returned.reply;
  }
  const takeHolds = (returned) => {
    if (state.disposed) return;
    const { parts: sentParts, files: sentFiles } = outbox.held();
    const shownText = draftText(parts);
    const before = reply;
    takeReply(returned);
    parts = withoutDraftParts(returned ? withDraftParts(parts, returned.parts) : parts, sentParts);
    known = [...remainingFiles([...(returned?.files || []), ...known], sentFiles).values()];
    if (showFiles() || draftText(parts) !== shownText || before !== reply) show({});
    if (returned) void writer.refresh();
  };
  const stopHolds = outbox.subscribe(takeHolds);
  const batch = edit => ({ edits: [{ owner, sequence: ++sequence, edit }] });
  const schedule = edit => writer.schedule(batch(edit));
  const sync = () => state.disposed ? undefined : writer.refresh();
  const capture = () => ({ ...taskCommentDraftValue(draftState.draft, availableFiles()), ...withReply(reply), parts });
  const editBody = (body, selection) => editDraftBody(parts, body, text => {
    const start = offset;
    offset += text.length;
    return { id: owner, start, text };
  }, selection);

  // The tray outlives this view while its uploads settle. Append only the
  // newly ready file to this task, leaving any newer draft edits intact.
  function keepUpload(file) {
    if (file.status !== "uploading") return;
    void file.pending.then(() => {
      if (file.status !== "ready" || !active()) return;
      const { files } = taskCommentDraftValue("", [file]);
      return writer.write(batch(editConversationDraft({}, { attachments: files }, [], [])));
    }).catch(() => {});
  }

  return {
    ...writer, sync,
    dispose() {
      stopHolds();
      recordings.dispose();
      writer.dispose();
      draftState.files.forEach(keepUpload);
    },
    availableFiles,
    capture,
    reply: () => reply,
    chooseReply(next) {
      schedule(editConversationDraft({ reply }, { reply: next }, [], []));
      reply = next;
    },
    async settle(draft, accept = active) {
      await settleDraft(address, accept, crypto.randomUUID(), draft.files, true, draft);
      await sync();
    },
    mark(operationId) {
      const draft = capture();
      return updateUiState(address, (held = { body: "" }) => held.body === draft.body
        ? { ...held, submittedOperationId: operationId, submittedClaim: { operationId, body: draft.body, parts: draft.parts, ...withReply(draft.reply) } } : held, active);
    },
    /** Take a send out of a draft this browser could not save. */
    discard: draft => state.disposed ? undefined : writer.write(
      batch(editConversationDraft({ attachments: draft.files, reply: draft.reply }, {}, draft.parts, [])), { includePending: true }),
    release: operationId => settleDraft(address, active, operationId, [], false).catch(() => {}),
    write(value) {
      const nextParts = editBody(value.body, { replace: true });
      const files = value.files || [];
      const edit = editConversationDraft({ attachments: known, reply }, { attachments: files, reply: value.reply }, parts, nextParts);
      reply = value.reply || null;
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
      const { files = [] } = taskCommentDraftValue("", availableFiles());
      return {
        ...send, files, sync, ...withReply(reply),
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

/** Who is sending: the account, device and task a send began under. */
export function taskCommentSender(state, owner = captureTaskAction(state)) {
  const scopeCurrent = taskCommentScope(state);
  const accept = () => scopeCurrent() && owner.accept();
  return {
    address: taskCommentDraftAddress(state), accept, scopeCurrent, service: state.writeOperations,
    assertCurrent() { if (!accept()) throw new Error("This task's session changed before sending the comment."); },
  };
}

const sending = new Set();
const sendingKey = state => JSON.stringify([App.accountEpoch, taskCommentDraftAddress(state)]);

/** A recording or a comment with secrets is out, and holds the draft still. */
export const taskCommentLocked = state => sending.has(sendingKey(state));

// The two task composers share the draft. Keep a second press or a remount
// from sending it while its first send is still flushing or settling.
function beginTaskCommentSend(state) {
  const key = sendingKey(state);
  if (sending.has(key)) return null;
  sending.add(key);
  return { ...taskCommentSender(state), release: () => sending.delete(key) };
}

export async function sendTaskComment(state, { flush, deliver, sending, refresh, refused }) {
  const send = beginTaskCommentSend(state);
  if (!send) return;
  let composing = true;
  const unlock = () => {
    if (!composing) return;
    composing = false;
    send.release();
    sending(false);
  };
  try {
    sending(true);
    await taskCommentOutbox(state).idle(); // the words sent just before leave first
    await flush();
    if (!send.accept() || isFinished(state.task)) return;
    const result = await deliver({ ...send, unlock });
    if (state.disposed || result === false) return;
    if (result?.phase === "ack") void refresh();
    else await refresh();
  } catch (error) {
    if (!state.disposed) refused(error);
  } finally {
    unlock();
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
    const submittedClaim = { operationId, body: draft.body, parts: draft.parts, ...withReply(draft.reply) };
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

function claimedParts(held, operationId, captured) {
  let claim = captured;
  if (!captured?.parts && held.submittedClaim?.operationId === operationId) {
    claim = held.submittedClaim;
  }
  if (held.bodyRanges && claim?.parts) return claim.parts;
  // A pre-upgrade tab can replace the whole value. Its text has no lineage.
  return matchingLegacyParts(held, claim, captured?.body);
}

function matchingLegacyParts(held, claim, fallbackBody) {
  if (claim?.parts?.length === 0) return [];
  return held.body?.trim() === (claim?.body ?? fallbackBody)?.trim() ? draftBodyParts(held) : [];
}

function settleDraft(address, active, operationId, sentFiles, applied, captured) {
  if (!active()) return Promise.resolve(false);
  return updateUiState(address, (held = { body: "" }) => {
    const parts = claimedParts(held, operationId, captured);
    const reply = captured?.reply || (held.submittedClaim?.operationId === operationId && held.submittedClaim.reply);
    const edit = editConversationDraft({ attachments: sentFiles, reply: reply || null }, {}, parts, []);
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
    operation.draft?.files || uploadedTaskFiles(operation.draft?.attachments), true,
    operation.draft);
}

export async function prepareTaskCommentPost(send, draft, previousOperationId, operationId) {
  await claimWords(send, draft, previousOperationId, operationId);
  return {
    operationId, assertCurrent: send.assertCurrent,
    async clear(whenUnstored) {
      const applied = await settleDraft(send.address, send.scopeCurrent, operationId, draft.files, true, draft);
      if (!applied && send.scopeCurrent()) await whenUnstored?.();
    },
    release: () => settleDraft(send.address, send.scopeCurrent, operationId, [], false).catch(() => {}),
  };
}

export async function availableCommentDraft(send, draft) {
  if (!draft.files?.length) return draft;
  const { value } = await readUiRecord(send.address) || {};
  const claimed = Object.values(value?.recordingSubmissions || {}).flat();
  return { ...draft, files: [...remainingFiles(draft.files, claimed).values()] };
}

export function withCommentFiles({ attachments: _attachments, ...params }, draft) {
  return { ...params, ...commentReplyParams(draft.reply), ...(draft.files?.length ? { attachments: draft.files.map(file => file.descriptor) } : {}) };
}

async function withRecordingAdmission(address, operationId, admit) {
  const name = recordingLock(address, operationId);
  admittingRecordings.add(name);
  try {
    if (globalThis.navigator?.locks) return await navigator.locks.request(name, admit);
    return await admit();
  } finally {
    admittingRecordings.delete(name);
  }
}

/** Tell `onAdmitted` once the write queue has taken this operation. */
export function watchCommentAdmission(service, operationId, onAdmitted) {
  let admitted = false;
  const observe = () => {
    if (admitted) return;
    const row = service.readOperations().find(operation => operation.operationId === operationId);
    if (row && !refused(row) && !row.unresolved) {
      admitted = true;
      onAdmitted();
    }
  };
  return service?.subscribe(observe) || (() => {});
}

/** A recording sends its own empty body. Its journal can take the files even
 * when the request is queued and the original tray has closed. */
export async function postTaskRecording(send, params, draft, post) {
  const operationId = crypto.randomUUID();
  return withRecordingAdmission(send.address, operationId, () => submitRecording(send, params, draft, post, operationId));
}

async function submitRecording(send, params, draft, post, operationId) {
  const { address, accept, scopeCurrent, service } = send;
  let files = send.files;
  if (files.length && service) {
    const marked = await updateUiState(address, (held = { body: "" }) => {
      files = [...remainingFiles(files, Object.values(held.recordingSubmissions || {}).flat()).values()];
      return files.length ? { ...held, recordingSubmissions: { ...held.recordingSubmissions, [operationId]: files } } : held;
    }, accept);
    if (!marked && service) throw new Error("Could not save the recording’s attachment draft.");
  }
  const voice = draft.files.at(-1);
  const attachments = [...files.map(file => file.descriptor), voice.descriptor];
  const submission = {
    operationId, assertCurrent: send.assertCurrent,
    release: () => files.length ? settleDraft(address, scopeCurrent, operationId, [], false).catch(() => {}) : undefined,
  };
  const takeReply = recordingReply(send);
  const stop = watchCommentAdmission(service, operationId, () => {
    void takeReply().finally(send.onAdmitted);
  });
  try {
    const answer = await post({ ...params, ...commentReplyParams(send.reply), attachments },
      { ...draft, ...withReply(send.reply), attachments, files: [...files, voice] }, submission);
    // An ack can still be followed by a refusal. The queue observer settles
    // durable claims from a final outcome, including after a reload.
    await takeReply();
    if (service?.readOperations().some(row => row.operationId === operationId)) return answer;
    await settleRecordingFiles(send, operationId, files);
    return answer;
  } finally {
    stop();
  }
}

// The queued recording takes its selection once, before unlocking the
// composer. Leave any newer selection, typed words and file claims alone.
function recordingReply(send) {
  let taking;
  return () => taking ??= send.reply
    ? settleDraft(send.address, send.scopeCurrent, crypto.randomUUID(), [], true, { reply: send.reply, parts: [] })
      .then(send.sync).catch(() => {})
    : Promise.resolve();
}

async function settleRecordingFiles(send, operationId, files) {
  const { address, scopeCurrent } = send;
  const applied = await settleDraft(address, scopeCurrent, operationId, files, true);
  if (!applied && scopeCurrent()) send.clearUnstoredFiles();
  await send.sync();
}
