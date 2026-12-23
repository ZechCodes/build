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
//   - while a reply is out, the draft record names its operation, and a box
//     that finds a submitted draft waits for the outcome instead of sending
//     the same words again.
//
// Files go up through `tasks.attach` and ride on the comment, as on the page.

import { isFinished, taskCommentRestriction } from "./trackerModel.js";
import { messageOf } from "./text.js";
import { notifyError } from "./notify.js";
import { watchUiState } from "./localUiState.js";
import { commentRecoveryDraft, prepareTaskCommentPost, sendTaskComment, taskCommentDraftAddress, taskCommentDraftValue, taskCommentFileDraft } from "./taskCommentDraft.js";
import { autoGrow, mountComposerAttachments } from "./composer.js";
import { mountComposerExpansion } from "./composerExpansion.js";
import { mountTaskVoice } from "./taskVoice.js";
import { taskAttachmentRefusal } from "./taskAttachments.js";
import { mountTaskCommentRecovery } from "./taskCommentRecovery.js";
import { provenExpiredFailure } from "./writeOperationIntent.js";
import { mountTaskChatMentions } from "./taskChatMentions.js";
import { createTaskChatSelection } from "./taskChatSelection.js";

const SEND_FAILED = "Could not send this reply";
const DRAFT_SAVE_DELAY_MS = 180;

/** Put text that came from elsewhere into the box without moving the reader:
 *  the caret and the field's own scroll stay where they were. */
function takeDraftInto(field, draft) {
  const { selectionStart: start, selectionEnd: end, scrollTop } = field;
  field.value = draft;
  if (field.ownerDocument.activeElement === field && typeof start === "number") {
    field.setSelectionRange(Math.min(start, draft.length), Math.min(end, draft.length));
  }
  field.scrollTop = scrollTop;
}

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
 * between mounts.
 */
export function mountTaskChatComposer(host, state, { inputId, refresh, mentions, session }) {
  const form = host.querySelector("[data-task-composer]");
  const field = form.querySelector("textarea");
  const send = form.querySelector("[data-task-chat-send]");
  const terminalNotice = form.querySelector("[data-task-comment-terminal]");
  const attachControl = form.querySelector(".composer-attach");
  const mentionControl = form.querySelector(".task-chat-mention");
  const terminal = () => isFinished(state.task);
  const canReply = () => Boolean(state.task) && !terminal();
  const reply = { draft: "", operationId: null, files: [], sending: false };
  const failures = new WeakMap();
  const submitted = submittedReplies(state, reply, () => sync());
  const fit = autoGrow(field);
  const expansion = mountComposerExpansion(form, {
    box: field.closest(".composer"), input: field, onChange: (open) => { if (open) fit(); },
  });
  const selection = createTaskChatSelection(field, session);
  let consuming = null;
  // The tray and the recovery notice report a change while they mount, before
  // the rest of the box exists. The mount ends with one `sync` for all of it.
  let wired = false;
  const changed = () => { if (wired) sync(); };

  const restoreFiles = taskCommentFileDraft();
  const saved = watchUiState(taskCommentDraftAddress(state), (value) => {
    if (typeof value?.body !== "string" || state.disposed) return;
    reply.draft = value.body;
    reply.operationId = value.submittedOperationId || null;
    restoreFiles(reply, value, attachments);
    changed();
  }, { debounceMs: DRAFT_SAVE_DELAY_MS });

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
    accepting: () => canReply() && !reply.sending,
    readAttachments: () => reply.files,
    writeAttachments: (entries, { saveDraft = true } = {}) => {
      reply.files = entries;
      if (saveDraft && !state.disposed) saved.schedule(taskCommentDraftValue(reply.draft, entries));
    },
    onChange: changed,
  });

  let voice = null;
  const hasContent = () => Boolean(reply.draft.trim()) || reply.files.length > 0;
  const busy = () => !canReply() || reply.sending || submitted.held() || Boolean(attachments?.busy());
  const canSend = () => hasContent() && !busy();

  function sync() {
    if (state.disposed) return;
    if (field.value !== reply.draft) {
      takeDraftInto(field, reply.draft);
      fit();
      selection.drawn();
    }
    submitted.resolve();
    syncTerminalControls();
    voice?.paintSend(send, {
      label: "Send reply", busy: busy(), takesComments: canReply(),
      hasText: Boolean(reply.draft.trim()), hasAttachments: reply.files.length > 0,
    });
    consumeSubmitted();
    recovery.sync();
  }

  function syncTerminalControls() {
    const finished = terminal();
    field.readOnly = !state.task || finished || reply.sending;
    terminalNotice.hidden = !finished;
    attachControl.hidden = mentionControl.hidden = !state.task || finished;
    const message = taskCommentRestriction(state.task);
    if (terminalNotice.textContent !== message) terminalNotice.textContent = message;
    if (finished) {
      field.setAttribute("aria-describedby", terminalNotice.id);
      mentionMenu.close();
    } else field.removeAttribute("aria-describedby");
  }

  async function clearDraft() {
    if (reply.draft || reply.operationId || reply.files.length) await saved.write({ body: "" });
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
      if (state.disposed || reply.sending || reply.operationId !== operationId || !submitted.current()) return;
      await clearDraft();
    }).finally(() => { consuming = null; }).catch(() => {});
  }

  function toSend() {
    if (!canSend()) return null;
    const files = attachments?.attachments() || [];
    const body = reply.draft.trim();
    if (!body && !files.length) return null;
    return { task_id: state.taskId, body, ...(files.length ? { attachments: files } : null) };
  }

  /** The draft is the reader's again when the reply provably did not land. */
  async function release(operationId) {
    const operation = submitted.operation(operationId);
    if (operation && !unapplied(operation)) return operation;
    if (reply.operationId === operationId) await saved.write(taskCommentDraftValue(reply.draft, reply.files)).catch(() => {});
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
    return saved.write({ ...taskCommentDraftValue(reply.draft, reply.files), submittedOperationId: operationId });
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

  /** The recording goes with the files; words in the box stay a draft. */
  async function sendRecording() {
    if (state.disposed || !voice.ready()) return false;
    const result = await voice.send();
    if (!state.disposed && !reply.draft.trim()) await clearDraft();
    return result;
  }

  function delivery() {
    if (voice.active()) return voice.ready() && !busy() ? sendRecording : null;
    const params = toSend();
    if (!params) return null;
    const files = reply.files, draft = taskCommentDraftValue(reply.draft, files), operationId = reply.operationId;
    return async (send) => {
      const submission = await prepareTaskCommentPost(send, draft, operationId);
      const result = await post(params, commentRecoveryDraft(params, draft), submission);
      await submission.clear(() => {
        if (!state.disposed && reply.files === files && reply.draft === draft.body) return clearDraft();
      });
      if (!state.disposed && files.length && reply.files === files) attachments?.clear({ saveDraft: false });
      return result;
    };
  }

  function sendReply() {
    if (state.disposed) return;
    if (attachments?.hasFailed()) {
      notifyError("Remove the failed attachment before sending this reply.");
      return;
    }
    const deliver = delivery();
    if (!deliver) return;
    return sendTaskComment(state, {
      flush: saved.flush, deliver, refresh, refused: reportReplyFailure,
      sending(value) { reply.sending = value; if (!state.disposed) sync(); },
    });
  }

  async function restoreDraft(draft) {
    await saved.ready;
    if (reply.sending) return false;
    if (state.disposed || !draft || hasContent() || voice.holds(draft.attachments)) return true;
    reply.files = draft.files || [];
    attachments?.restoreDraft();
    await saved.write(taskCommentDraftValue(draft.body || "", reply.files));
    return true;
  }

  async function retry(row) {
    if (terminal()) throw new Error(taskCommentRestriction(state.task));
    await refresh();
    if (terminal()) throw new Error(taskCommentRestriction(state.task));
    const draft = row.draft || {};
    const params = { task_id: state.taskId, body: draft.body || "", ...(draft.attachments?.length ? { attachments: draft.attachments } : {}) };
    await post(params, draft);
    voice.landed(params.attachments);
    if (reply.draft === draft.body) await clearDraft();
    void refresh();
  }

  function typed() {
    if (terminal()) return;
    reply.draft = field.value;
    reply.operationId = null;
    saved.schedule(taskCommentDraftValue(field.value, reply.files));
    sync();
  }

  const recovery = mountTaskCommentRecovery({
    host, service: state.writeOperations, taskId: state.taskId, projectId: state.projectId,
    restoreDraft, retry, onChange: changed, canRetry: canReply, onTerminal: () => void refresh(),
  });
  const mentionMenu = mountTaskChatMentions(form, { field, options: mentions, onInsert: typed });

  const worthSubmitting = () => Boolean(field.value.trim()) || Boolean(attachments?.attachments().length)
    || Boolean(attachments?.hasFailed());
  field.oninput = typed;
  field.onkeydown = (event) => {
    if (event.isComposing || event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    if (worthSubmitting()) form.requestSubmit();
  };
  // Pressing send keeps the keyboard up on a phone: the field never blurs.
  send.onmousedown = (event) => {
    if (form.ownerDocument.activeElement === field) event.preventDefault();
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    if (state.disposed || terminal()) return;
    if (voice.recording()) {
      void voice.stop();
      return;
    }
    if (!voice.active()) field.focus({ preventScroll: true });
    void sendReply();
  };
  voice = mountTaskVoice(form, {
    inputId, state, upload, post, tray: () => state.disposed ? null : attachments, onChange: changed,
    queued: (error) => Boolean(failures.get(error)) && !unapplied(failures.get(error)),
  });
  wired = true;
  sync();

  return {
    sync,
    focus: () => field.focus({ preventScroll: true }),
    /** The last keystroke is saved on the way out; see `watchUiState`. */
    dispose() {
      voice.dispose();
      expansion.dispose();
      selection.dispose();
      mentionMenu.dispose();
      recovery.dispose();
      saved.dispose();
    },
  };
}
