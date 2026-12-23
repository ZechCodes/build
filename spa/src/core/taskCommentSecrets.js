// The secrets a task comment carries, for whichever box writes the comment
// (#367): the full task page's (core/trackerTaskPage.js) and the task chat's
// (core/taskChatComposer.js).
//
// The staged draft, its journal and the send itself belong to one form
// (core/taskSecretForm.js), addressed by account and task, so both boxes show
// one draft and neither can hold another task's. This module is that form
// joined to a comment box: the attach menu, the chips in the tray, the status
// and Discard lines, and the rule that words written beside a secret are never
// sent without it.

import { confirmAction } from "./confirm.js";
import { notifyError } from "./notify.js";
import { uploadedTaskFiles } from "./taskAttachments.js";
import { mountTaskSecretForm } from "./taskSecretForm.js";
import { pendingTaskComment } from "./taskSecretSubmission.js";
import { messageOf } from "./text.js";
import { timelineRows } from "./trackerTimeline.js";

const NO_ROWS = Object.freeze([]);

/**
 * `state` is the surface's: `deviceId`, `projectId`, `taskId`, `callRpc`,
 * `disposed`. `draft` is its live comment draft: `draft`, `files`, `sending`.
 * `saved()` answers the task's draft record (core/taskCommentDraft.js) and
 * `tray()` its attachment tray, or null before there is one. `onChange()` is
 * told whenever what is drawn may differ.
 */
export function mountTaskCommentSecrets(state, draft, { saved, tray, eligible, clearDraft, refresh, onChange }) {
  let box = null, drawnChips = "", restored = null;
  let pendingId = null, pendingRows = NO_ROWS;

  const form = mountTaskSecretForm({
    deviceId: state.deviceId, projectId: state.projectId, taskId: state.taskId, call: state.callRpc,
    target: "comment", eligible, onChange: () => { sync(); onChange(); }, onAccepted: settle,
  });
  const pending = () => Boolean(form.pending());
  const locked = () => pending() || form.busy();

  /** The comment is filed: what it carried leaves the draft, and nothing the
   *  reader has written since. */
  async function settle(_answer, attempt, current) {
    if (attempt.formDraft?.comment) await saved().settle(attempt.formDraft.comment, current);
    else if (draft.draft.trim() === attempt.params.body && current()) await clearDraft();
    if (!state.disposed) void refresh();
  }

  function sync() {
    if (!box || !tray()) return;
    tray().setSecretAttachable(form.attachable() && !draft.sending);
    restoreRefused();
    paintChips();
    form.wireStatus(box);
    const discardButton = box.querySelector("[data-task-comment-discard]");
    discardButton.hidden = !form.hasContent() || pending();
    discardButton.disabled = draft.sending || form.busy();
  }

  function paintChips() {
    const chips = form.chipsHtml();
    if (chips !== drawnChips) {
      drawnChips = chips;
      tray().refresh();
    }
    form.wireChips(box.querySelector(".composer-tray"));
  }

  /** A refused comment gives its files back once, to a tray that has none. */
  function restoreRefused() {
    const refused = form.refused();
    if (!refused || restored === refused.localId) return;
    restored = refused.localId;
    if (draft.files.length || !refused.params.attachments?.length) return;
    draft.files = uploadedTaskFiles(refused.params.attachments);
    tray().restoreDraft();
  }

  async function discard() {
    const sure = await confirmAction({
      title: "Discard this comment?", intro: "The draft and its attached secrets will be discarded.",
      confirmLabel: "Discard", cancelLabel: "Keep writing", danger: true,
    });
    if (!sure || state.disposed) return;
    try {
      await form.discard();
      await clearDraft();
    } catch (error) {
      if (!state.disposed) notifyError("Could not discard this comment", messageOf(error));
    }
  }

  return {
    sync,
    /** Whether a comment with secrets is on its way, or its secrets are
     *  changing: the draft holds still meanwhile. */
    locked,
    pending,
    hasContent: form.hasContent,
    closeModal: form.closeModal,
    /** What `mountComposerAttachments` takes to offer secrets in its menu. */
    trayOptions: {
      projectOnlySecrets: true, onSecret: form.open, extraChipsHtml: form.chipsHtml,
      wireExtraChips: form.wireChips, hasExtra: form.hasContent,
    },
    /** Join the box, once its tray is mounted. */
    attach(element) {
      box = element;
      box.querySelector("[data-task-comment-discard]").onclick = () => void discard();
      sync();
    },
    /** The comment on its way as timeline rows, the same array until it changes. */
    pendingRows() {
      const attempt = form.pending();
      if ((attempt?.localId ?? null) !== pendingId) {
        pendingId = attempt?.localId ?? null;
        pendingRows = attempt ? timelineRows([pendingTaskComment(attempt)]) : NO_ROWS;
      }
      return pendingRows;
    },
    /** Send `params` with the staged secrets. Answers false only when there
     *  are none, so the words are the caller's to send plainly. `expected` is
     *  what the reader saw at Send; the saved draft also counts, because a box
     *  can be closed, or sent from, before its chips are drawn. */
    async submit(send, params, comment, expected) {
      if (!expected && !await form.hasSavedDraft()) return false;
      if (state.disposed || !send.accept()) return true;
      return Boolean(await form.submit(params, { formDraft: { comment } })) || expected;
    },
    dispose: form.dispose,
  };
}
