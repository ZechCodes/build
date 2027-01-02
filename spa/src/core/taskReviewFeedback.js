// Review drafts stay with their saved revision; verdicts end an ordered batch.
import { messageOf, esc } from "./text.js";
import { fieldTraits } from "./fieldTraits.js";
import { spaceErrorNotice } from "./spaceNotices.js";
import { confirmReviewVerdict } from "./taskReviewVerdictConfirm.js";
import { createTaskReviewBatch } from "./taskReviewBatch.js";
import { createReviewInlineComposer } from "./taskReviewInlineComposer.js";
import { assigneeOptions, selectedOptionId, assignableAgents } from "./trackerAssignee.js";
import { openAssigneePicker } from "./trackerAssigneePicker.js";

const snapshotIdOf = (snapshot) => snapshot?.id || snapshot?.snapshot_id || "";
const validAnchor = (anchor, snapshotId) => !anchor || anchor.snapshot_id === snapshotId
  && typeof anchor.directory_id === "string" && typeof anchor.path === "string"
  && ["old", "new"].includes(anchor.side) && Number.isSafeInteger(anchor.line) && anchor.line > 0;
const decidingReviewer = (reviewer, task) => reviewer.kind === "user"
  || reviewer.kind === "agent" && task?.assignee?.kind === "agent" && reviewer.agent_id === task.assignee.agent_id;

function draftHtml(draft, locked) {
  const place = draft.anchor ? `${draft.anchor.path}:${draft.anchor.line} · ${draft.anchor.side}` : "Reply";
  return `<li data-review-draft="${esc(draft.id)}"><button class="task-review-draft-jump" type="button" data-review-draft-jump>${esc(place)}</button>
    <p>${esc(draft.body)}</p><div class="row"><button class="btn" type="button" data-review-draft-edit${locked ? " disabled" : ""}>Edit</button><button class="btn" type="button" data-review-draft-remove${locked ? " disabled" : ""}>Remove</button></div></li>`;
}

const hasComments = (drafts, summary) => drafts.length > 0 || Boolean(summary.trim());

function failureAdvice({ unknown, canRetry, canEdit }) {
  if (unknown) return "Retry checks the task first and won't send it twice.";
  if (canRetry && canEdit) return 'Your review is saved here. Retry the saved review to send it, or edit the pending comments.';
  if (canRetry) return 'Your review is saved here. Retry the saved review to send it.';
  return 'The review could not finish. Pending comments are kept here; edit them to try again.';
}

function progressMessage({ route, waitsForDevice }) {
  if (route === 'ordinary') return 'Sending review…';
  if (waitsForDevice) return 'Review saved. It will send when this device is available and this review is open.';
  return 'Review saved. Waiting for acknowledgement; it will send when this device is available.';
}

function submissionMessage(state, sending) {
  if (state.error) return `${state.error} ${failureAdvice(state)}`;
  if (state.submission) return progressMessage(state.submission);
  return sending ? 'Saving review…' : '';
}

export function mountTaskReviewFeedback(host, options) {
  const notifyError = spaceErrorNotice();
  const { deviceId, projectId, taskId, snapshot, callRpc, writeOperations, taskNumber, priorAnchors,
    verdictHost = host, allowOpinion = true, reviewMode, support = {}, task = null, reviewer = { kind: "user" }, latestSnapshotId = () => null, onSent, onJump,
    onCount = () => {}, placeComposer } = options;
  const allowComments = () => options.allowComments?.() !== false;
  const canReject = support.reject && reviewMode === "pull_request";
  let disposed = false;
  let sending = false;
  let confirming = false;
  let state = { drafts: [], summary: "" };
  const refreshedFailures = new Set();
  host.innerHTML = `<section class="task-review-pending" data-review-pending aria-label="Pending review comments">
    <h3>Pending <span data-review-count>0</span></h3><p class="sub" data-review-draft-revision></p>
    <table data-review-reply-composer><tbody></tbody></table><ol data-review-drafts></ol><label class="create-label">Summary (optional)<textarea rows="2" data-review-summary ${fieldTraits("prose")} placeholder="Summarize your review"></textarea></label>
    <button class="btn" type="button" data-review-comment-batch>Comment</button><p class="sub" data-review-submit-status role="status"></p><button class="btn" type="button" data-review-recover hidden>Edit pending comments</button><button class="btn" type="button" data-review-retry hidden>Retry saved review</button></section>`;
  const bar = document.createElement("div");
  bar.className = "task-review-verdict-bar";
  bar.innerHTML = '<button class="btn" type="button" data-review-verdict="request_changes">Request changes</button><button class="btn primary" type="button" data-review-verdict="approve">Approve</button>';
  if (canReject) bar.insertAdjacentHTML("afterbegin", '<button class="btn danger" type="button" data-review-verdict="reject">Reject</button>');
  verdictHost.append(bar);
  const summary = host.querySelector('[data-review-summary]');
  const historical = () => Boolean(latestSnapshotId()) && latestSnapshotId() !== snapshotIdOf(snapshot);
  const batch = createTaskReviewBatch({ deviceId, projectId, taskId, taskNumber, snapshot, callRpc, writeOperations, priorAnchors, onSent: reportSent,
    onChange: (saved) => {
      state = saved;
      if (saved.failure) refreshTerminalFailure(saved.failure.code, saved.failure.operationId);
      paint();
    } });
  const composer = createReviewInlineComposer({ batch, snapshotNumber: snapshot.number, placeComposer: (row, anchor) => {
    if (placeComposer?.(row, anchor)) return;
    if (!row.parentNode) options.onFallbackComposer?.();
    host.querySelector('[data-review-reply-composer] tbody').append(row);
  } });
  const commentButton = host.querySelector('[data-review-comment-batch]');

  function paintSubmission() {
    host.querySelector('[data-review-submit-status]').textContent = submissionMessage(state, sending);
    host.querySelector('[data-review-recover]').hidden = !state.canEdit || sending;
    host.querySelector('[data-review-retry]').hidden = !state.canRetry;
    host.querySelector('[data-review-retry]').disabled = sending || !allowComments();
  }

  function paint() {
    if (disposed) return;
    if (options.keepReadingPlace) options.keepReadingPlace(paintContent);
    else paintContent();
  }

  function paintContent() {
    const drafts = state.drafts.filter((draft) => draft.body.trim());
    host.querySelector('[data-review-count]').textContent = String(drafts.length);
    host.querySelector('[data-review-drafts]').innerHTML = drafts.map((draft) => draftHtml(draft, Boolean(state.submission))).join("");
    if (summary !== document.activeElement && summary.value !== state.summary) summary.value = state.summary || "";
    const revision = host.querySelector('[data-review-draft-revision]');
    revision.textContent = historical()
      ? `Drafts belong to earlier revision ${snapshot.number}. Opinions on this earlier revision do not change the current review status.`
      : `Revision ${snapshot.number}`;
    bar.querySelectorAll('[data-review-verdict]').forEach((button) => {
      button.disabled = !verdictAllowed(button.dataset.reviewVerdict) || busy() || confirming;
      button.title = historical() ? "Choose the latest revision to submit a verdict." : "";
    });
    commentButton.disabled = !allowComments() || busy() || !hasComments(drafts, state.summary);
    summary.disabled = !allowComments() || busy();
    paintSubmission();
    onCount(drafts.length);
    options.onFeedbackState?.({ count: drafts.length, summary: Boolean(state.summary?.trim()),
      pending: Boolean(state.submission), error: Boolean(state.error) });
  }

  const opinionAllowed = () => allowComments() && allowOpinion && !historical();
  const verdictAllowed = (verdict) => opinionAllowed() && (verdict !== "reject" || canReject && decidingReviewer(reviewer, task));
  const busy = () => sending || Boolean(state.submission);
  function refreshTerminalFailure(code, operationId) {
    if (disposed || code !== "task_terminal" || refreshedFailures.has(operationId)) return;
    if (operationId) refreshedFailures.add(operationId);
    void Promise.resolve(options.onTerminal?.()).catch(() => {});
  }

  function reportFailure(error) {
    if (disposed) return;
    notifyError("Could not submit review", messageOf(error));
    refreshTerminalFailure(error.error_code || error.code, error.operation_id);
  }

  function reportSent() {
    if (disposed) return;
    options.onSubmitted?.();
    void Promise.resolve(onSent?.()).catch(() => {});
  }

  function canSend(verdict) {
    return !disposed && allowComments() && !busy() && (!verdict || verdictAllowed(verdict));
  }

  async function send(verdict = "") {
    if (!canSend(verdict)) return;
    sending = true; composer.close(); paint();
    try {
      await batch.submit(verdict);
      reportSent();
    } catch (error) {
      reportFailure(error);
    } finally { sending = false; paint(); }
  }
  async function confirmVerdict(verdict) {
    if (disposed || confirming || busy() || !verdictAllowed(verdict)) return;
    confirming = true; paint();
    const count = state.drafts.filter((draft) => draft.body.trim()).length;
    const answer = await confirmReviewVerdict({ verdict, revision: snapshot.number, count, summary: state.summary, handoff: canReject,
      signal: options.confirmationSignal, scrollable: false,
      author: support.author && options.authorLabel ? options.authorLabel : "The author" });
    confirming = false; paint();
    if (!answer.confirmed || disposed) return;
    if (verdict === "reject") await batch.summary(answer.reason);
    await send(verdict);
  }

  summary.oninput = () => { void batch.summary(summary.value); };
  commentButton.onclick = () => void send();
  bar.querySelectorAll('[data-review-verdict]').forEach((button) => {
    button.onclick = () => void confirmVerdict(button.dataset.reviewVerdict);
  });
  host.querySelector('[data-review-retry]').onclick = async () => {
    if (sending || !allowComments()) return;
    sending = true; paint();
    try { await batch.retry(); reportSent(); }
    catch (error) { reportFailure(error); }
    finally { sending = false; paint(); }
  };
  host.querySelector('[data-review-recover]').onclick = async () => {
    try { await batch.recover(); }
    catch (error) { notifyError("Could not edit pending comments", messageOf(error)); }
  };
  function leaveDialog(target, draft) {
    if (draft.anchor && target.closest('[data-review-draft-jump], [data-review-draft-edit]')) options.onDraftJump?.();
  }
  host.onclick = (event) => {
    const row = event.target.closest('[data-review-draft]');
    if (!row) return;
    const draft = state.drafts.find((draft) => draft.id === row.dataset.reviewDraft);
    if (!draft) return;
    leaveDialog(event.target, draft);
    if (event.target.closest('[data-review-draft-jump]')) { onJump?.(draft.anchor, draft.view); return; }
    if (state.submission) return;
    if (event.target.closest('[data-review-draft-edit]')) {
      void Promise.resolve(onJump?.(draft.anchor, draft.view)).then(() => { if (!disposed) composer.edit(draft); });
    }
    if (event.target.closest('[data-review-draft-remove]')) { composer.remove(draft.id); void batch.remove(draft.id); }
  };
  paint();
  return {
    ready: batch.ready,
    update: paint,
    placeComposer: composer.place,
    captureComposerFocus: composer.captureFocus,
    comment(anchor = null, replyTo = null, view = "changes") {
      if (disposed || !allowComments() || !validAnchor(anchor, snapshotIdOf(snapshot))) return;
      return composer.comment(anchor, replyTo, view);
    },
    dispose() { disposed = true; composer.dispose(); batch.dispose(); bar.remove(); host.onclick = null; },
  };
}

/** Route a saved snapshot to any ordinary task assignee. */
export function openTaskReviewer({ task, snapshot, feed, projectKey, deviceId, projectId, catalog = null, callRpc, onAssigned = null }) {
  const groups = assignableAgents(typeof feed === "function" ? feed() : feed, projectKey);
  const number = snapshot?.number ?? snapshot?.snapshot_number ?? snapshotIdOf(snapshot);
  return openAssigneePicker({
    task,
    deviceId,
    projectId,
    options: assigneeOptions(groups),
    current: selectedOptionId(task.assignee),
    catalog: typeof catalog === "function" ? catalog() : catalog,
    callRpc,
    onAssigned,
    note: `Review revision ${number} of task #${task.number ?? task.id}.`,
  });
}
