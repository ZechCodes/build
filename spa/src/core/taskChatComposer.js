// The task conversation's reply box (#1665, under #1661).
//
// A reply is a task comment, so this is the full task page's comment box
// (core/trackerTaskPage.js) with fewer controls, and it shares that box's
// state rather than keeping a second copy of it:
//
//   - the draft is the task's own draft record (`tracker-task` / `draft`), so
//     the chat and the page show one text, a draft follows the task across
//     panes, layouts and visits, and a box that fell behind paints the newer
//     text instead of saving over it (core/localUiState.js);
//   - a send is `tasks.comment` with the page's owner, so the write queue's
//     record of it (sent, refused, outcome unknown) is the same on both;
//   - the words leave the box as they are sent (core/taskCommentSend.js). A
//     box that finds a submitted draft from before a reload, or from another
//     tab, waits for the outcome instead of sending the same words again.
//
// Files go up through `tasks.attach` and ride on the comment, as on the page.
// So do secrets, by reference: their values stay in the secret form
// (core/taskCommentSecrets.js), which both boxes share.

import { mountTaskCommentStatus } from "./taskCommentStatus.js";
import { isFinished, taskCommentRestriction } from "./trackerModel.js";
import { messageOf } from "./text.js";
import { notifyError } from "./notify.js";
import { mountCommentReply } from "./taskCommentReplies.js";
import { availableCommentDraft, commentReplyParams, commentRecoveryDraft, consumeTaskCommentDraft, postTaskRecording,
  sendTaskComment, taskCommentDraftValue, watchTaskCommentDraft, withCommentFiles } from "./taskCommentDraft.js";
import { sendTaskWords } from "./taskCommentSend.js";
import { taskCommentOutbox } from "./taskCommentOutbox.js";
import { takeDraftInto } from "./takeDraftInto.js";
import { trackDraftInput } from "./draftEdits.js";
import { autoGrow, keepFieldFocusOnSend, mountComposerAttachments } from "./composer.js";
import { mountComposerExpansion } from "./composerExpansion.js";
import { mountTaskVoice } from "./taskVoice.js";
import { taskAttachmentRefusal } from "./taskAttachments.js";
import { mountTaskCommentRecovery } from "./taskCommentRecovery.js";
import { mountTaskCommentSecrets } from "./taskCommentSecrets.js";
import { provenExpiredFailure } from "./writeOperationIntent.js";
import { mountTaskChatMentions } from "./taskChatMentions.js";
import { createTaskChatSelection } from "./taskChatSelection.js";

const SEND_FAILED = "Could not send this reply";

const unapplied = (operation) => provenExpiredFailure(operation)
  || (operation.state === "failed" && (operation.effect || operation.confirmation?.effect) === "unapplied");

/** What the write queue knows about the reply the draft record says is out.
 *  A draft another tab submitted names an operation this tab may not hold yet;
 *  until the queue has answered for it, the box does not offer to send. */
function submittedReplies(state, reply, onResolved) {
  const fetched = new Map();
  let checked = null;
  let checking = null;
  const owns = (row) => row?.owner?.kind === "task-comment" && row.owner.taskId === state.taskId
    && row.owner.projectId === state.projectId;
  const operation = (operationId) => state.writeOperations?.readOperations()
    .find((row) => row.operationId === operationId && owns(row)) || fetched.get(operationId);
  const current = () => {
    const held = operation(reply.operationId);
    return held && !unapplied(held) ? held : null;
  };

  function lookUp(operationId) {
    if (checking === operationId) return;
    checking = operationId;
    void state.writeOperations.get(operationId).then((row) => {
      if (owns(row)) fetched.set(operationId, row);
      checked = operationId;
      checking = null;
      if (!state.disposed) onResolved();
    }).catch(() => {});
  }

  return {
    operation,
    current,
    /** Whether the draft is a reply already on its way, or may be. */
    held: () => Boolean(current())
      || Boolean(reply.operationId && state.writeOperations && checked !== reply.operationId),
    resolve() {
      const operationId = reply.operationId;
      if (!operationId || checked === operationId) return;
      if (operation(operationId) || !state.writeOperations?.get) checked = operationId;
      else lookUp(operationId);
    },
  };
}

/**
 * `state` is the mount's: `deviceId`, `projectId`, `taskId`, `callRpc`,
 * `writeOperations`, `disposed`. `refresh()` re-reads the task. `mentions()`
 * answers who the "@" menu can name. `session` is what the task remembers
 * between mounts. `readOnly()` says the task's project is archived, and
 * `onSecrets()` is told when the reply's secrets, or the reply they are on its
 * way with, may have changed.
 */
export function mountTaskChatComposer(host, state, { inputId, refresh, mentions, session, readOnly, onSecrets, openStatus, reviewSupport }) {
  const form = host.querySelector("[data-task-composer]");
  const field = form.querySelector("textarea");
  const send = form.querySelector("[data-task-chat-send]");
  const syncStatus = mountTaskCommentStatus(field, state, { readOnly, reviewSupport, openStatus, refresh });
  const attachControl = form.querySelector(".composer-attach");
  const mentionControl = form.querySelector(".task-chat-mention");
  const mentionPress = form.querySelector("[data-task-chat-mention]");
  const terminal = () => isFinished(state.task);
  const canReply = () => Boolean(state.task) && !terminal();
  const reply = { draft: "", operationId: null, files: [], sending: false };
  const outbox = taskCommentOutbox(state);
  const failures = new WeakMap();
  const submitted = submittedReplies(state, reply, () => sync());
  const inputRange = trackDraftInput(field);
  const expansion = mountComposerExpansion(form, {
    box: field.closest(".composer"), input: field, fit: autoGrow(field),
  });
  const selection = createTaskChatSelection(field, session);
  let consuming = null;
  // The tray and the recovery notice report a change while they mount, before
  // the rest of the box exists. The mount ends with one `sync` for all of it.
  let wired = false;
  const changed = () => { if (wired) sync(); };

  const saved = watchTaskCommentDraft(state, reply, () => attachments, (value) => {
    if (typeof value?.body !== "string" || state.disposed) return;
    reply.draft = value.body;
    reply.operationId = value.submittedOperationId || null;
    changed();
  });

  const quoting = mountCommentReply(field, saved);
  const secrets = mountTaskCommentSecrets(state, reply, {
    saved: () => saved, tray: () => attachments, clearDraft, refresh, onChange: onSecrets,
    eligible: () => canReply() && !readOnly(),
  });

  const upload = (file, base64) => {
    if (terminal()) throw new Error(taskCommentRestriction(state.task));
    return state.callRpc("tasks.attach", {
      project_id: state.projectId, filename: file.name, content_b64: base64,
    }).catch((error) => { throw new Error(taskAttachmentRefusal(error)); });
  };
  const attachments = mountComposerAttachments(form, {
    ids: { input: inputId },
    upload,
    onError: (message) => notifyError("Could not attach that file", message),
    accepting: () => canReply() && !reply.sending && !secrets.pending(),
    ...secrets.trayOptions,
    readAttachments: () => reply.files,
    writeAttachments: (entries, { saveDraft = true } = {}) => {
      reply.files = entries;
      if (saveDraft && !state.disposed) saved.files(entries);
    },
    onChange: changed,
  });

  let voice = null;
  const hasContent = () => Boolean(saved.reply() || reply.draft.trim()) || reply.files.length > 0;
  const busy = () => !canReply() || reply.sending || submitted.held() || secrets.locked() || Boolean(attachments?.busy());
  const carries = () => saved.availableFiles().length > 0 || secrets.hasContent();
  const canSend = () => !busy() && (Boolean(reply.draft.trim()) || carries());

  function sync() {
    if (state.disposed) return;
    if (field.value !== reply.draft) {
      takeDraftInto(field, reply.draft);
      expansion.fit();
      selection.drawn();
    }
    quoting.sync(saved.reply());
    submitted.resolve();
    syncTerminalControls();
    voice?.paintSend(send, {
      label: "Send reply", busy: busy(), takesComments: canReply(),
      hasText: Boolean(reply.draft.trim()), hasAttachments: carries(),
    });
    secrets.sync();
    consumeSubmitted();
    recovery.sync();
  }

  function syncTerminalControls() {
    const finished = terminal();
    field.readOnly = !state.task || finished || reply.sending || secrets.locked();
    mentionPress.disabled = secrets.locked();
    syncStatus(hasContent() || secrets.hasContent() || voice?.active());
    if (secrets.locked() || finished) mentionMenu.close();
    attachControl.hidden = mentionControl.hidden = !state.task || finished;
  }

  async function clearDraft() {
    if (reply.draft || reply.operationId || reply.files.length || saved.reply()) await saved.write({ body: "" });
    if (!state.disposed && reply.files.length) attachments?.clear({ saveDraft: false });
  }

  /** A reply this draft names has landed (sent from here before a reload, or
   *  from the page): the words are said, so the box empties. */
  function consumeSubmitted() {
    const operation = submitted.current();
    if (!operation || consuming || reply.sending) return;
    const operationId = operation.operationId;
    consuming = operationId;
    void saved.ready.then(async () => {
      const current = () => !state.disposed && !reply.sending && reply.operationId === operationId && Boolean(submitted.current());
      if (current()) await consumeTaskCommentDraft(state, operation, current);
    }).finally(() => { consuming = null; }).catch(() => {});
  }

  function toSend() {
    if (!canSend()) return null;
    const files = attachments?.attachments() || [];
    const body = reply.draft.trim();
    if (!body && !files.length && !secrets.hasContent()) return null;
    return { task_id: state.taskId, body, ...(files.length ? { attachments: files } : null) };
  }

  /** The draft is the reader's again when the reply provably did not land. */
  async function release(operationId) {
    const operation = submitted.operation(operationId);
    if (operation && !unapplied(operation)) return operation;
    if (reply.operationId === operationId) await saved.release(operationId);
    return operation;
  }

  async function post(params, draft = null, submission = null) {
    const operationId = submission?.operationId || crypto.randomUUID();
    if (!submission) await markCurrentReply(params.body, operationId);
    try {
      submission?.assertCurrent();
      if (terminal()) throw new Error(taskCommentRestriction(state.task));
      return await state.callRpc("tasks.comment", params, {
        operationId,
        owner: { kind: "task-comment", taskId: state.taskId, projectId: state.projectId },
        draft: draft || commentRecoveryDraft(params, taskCommentDraftValue(reply.draft, reply.files)),
      });
    } catch (error) {
      throw await releaseFailedReply(error, operationId, submission);
    }
  }

  function markCurrentReply(body, operationId) {
    if (reply.draft.trim() !== body) return;
    return saved.mark(operationId);
  }

  async function releaseFailedReply(error, operationId, submission) {
    const failure = error instanceof Error ? error : new Error(String(error));
    // A failure the write queue holds is drawn by the recovery notice.
    const operation = submission ? submitted.operation(operationId) : await release(operationId);
    if (submission && (!operation || unapplied(operation))) await submission.release();
    failures.set(failure, operation);
    return failure;
  }

  function reportReplyFailure(error) {
    if (failures.get(error)) return;
    if (error.code === "task_terminal" || error.error_code === "task_terminal") void refresh();
    notifyError(SEND_FAILED, messageOf(error));
  }

  /** The recording goes with the files; words and secrets stay a draft. */
  function sendRecording(send) {
    if (state.disposed || !voice.ready()) return false;
    return voice.send(saved.recording(send));
  }

  /** What holds the box until it is on its way: a recording, or secrets. */
  function heldDelivery(params) {
    if (voice.active()) return sendRecording;
    const draft = saved.capture();
    return async (send) => {
      const available = await availableCommentDraft(send, draft);
      await secrets.submit(send, withCommentFiles(params, available), available, true);
      return false;
    };
  }

  function sendHeld(params) {
    return sendTaskComment(state, {
      flush: saved.flush, deliver: heldDelivery(params), refresh, refused: reportReplyFailure,
      sending(value) { reply.sending = value; if (!state.disposed) sync(); },
    });
  }

  function sendReply() {
    if (state.disposed) return;
    if (attachments?.hasFailed()) {
      notifyError("Remove the failed attachment before sending this reply.");
      return;
    }
    if (voice.active()) return voice.ready() && !busy() ? sendHeld() : undefined;
    const params = toSend();
    if (!params) return;
    if (secrets.hasContent()) return sendHeld(params);
    return sendTaskWords(state, { params, draft: saved.capture(), previousOperationId: reply.operationId }, {
      host, saved, secrets, post, refresh, refused: reportReplyFailure,
    });
  }

  async function restoreDraft(draft) {
    await saved.ready;
    if (reply.sending || outbox.holding()) return false; // it is asked again once the box is free
    if (state.disposed || !draft || hasContent() || voice.holds(draft.attachments)) return true;
    reply.files = draft.files || [];
    attachments?.restoreDraft();
    await saved.write({ ...taskCommentDraftValue(draft.body || "", reply.files), reply: draft.reply });
    return true;
  }

  async function retry(row) {
    if (terminal()) throw new Error(taskCommentRestriction(state.task));
    await refresh();
    if (terminal()) throw new Error(taskCommentRestriction(state.task));
    const draft = row.draft || {};
    const params = { task_id: state.taskId, body: draft.body || "", ...commentReplyParams(draft.reply), ...(draft.attachments?.length ? { attachments: draft.attachments } : {}) };
    const sent = saved.capture();
    await post(params, draft);
    voice.landed(params.attachments, false);
    await saved.settle({ body: sent.body, files: draft.files, reply: draft.reply, parts: sent.body.trim() === params.body ? sent.parts : [] });
    void refresh();
  }

  function typed(event) {
    if (terminal()) return;
    reply.draft = field.value;
    reply.operationId = null;
    saved.type(field.value, inputRange(event));
    sync();
  }

  const recovery = mountTaskCommentRecovery({
    host, service: state.writeOperations, taskId: state.taskId, projectId: state.projectId,
    restoreDraft, retry, onChange: changed, canRetry: canReply, onTerminal: () => void refresh(),
  });
  const mentionMenu = mountTaskChatMentions(form, { field, options: mentions, onInsert: typed });

  const worthSubmitting = () => Boolean(field.value.trim()) || Boolean(attachments?.attachments().length)
    || Boolean(attachments?.hasFailed()) || secrets.hasContent();
  field.oninput = typed;
  field.onkeydown = (event) => {
    if (event.isComposing || event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    if (worthSubmitting()) form.requestSubmit();
  };
  keepFieldFocusOnSend(send, field);
  form.onsubmit = (event) => {
    event.preventDefault();
    if (state.disposed || terminal()) return;
    if (!voice.active()) field.focus({ preventScroll: true });
    void sendReply();
  };
  const queued = error => Boolean(failures.get(error)) && !unapplied(failures.get(error));
  voice = mountTaskVoice(form, {
    inputId, state, upload,
    post: (params, draft, send) => postTaskRecording(send, params, draft, post),
    tray: () => state.disposed ? null : attachments, onChange: changed,
    queued,
  });
  wired = true;
  secrets.attach(form);
  sync();

  return {
    sync,
    selectReply: quoting.select,
    focus: () => field.focus({ preventScroll: true }),
    /** The reply on its way with secrets, for the transcript. */
    pendingRows: secrets.pendingRows,
    /** The chat left the screen: a secret still being typed goes with it. */
    hidden: secrets.closeModal,
    /** The last keystroke is saved on the way out; see `watchUiState`. */
    dispose() {
      secrets.dispose();
      voice.dispose();
      expansion.dispose();
      selection.dispose();
      mentionMenu.dispose();
      recovery.dispose();
      quoting.dispose();
      saved.dispose();
    },
  };
}
