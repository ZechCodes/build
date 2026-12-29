// The conversation and the review dialog share one live feedback controller.
import "../styles/taskReviewDecision.css";
import { ICON_CHECK, ICON_CLOCK, ICON_GIT_MERGE, ICON_TRIANGLE_ALERT, ICON_X } from "./icons.js";
import { modalDialogHtml, openModal } from "./modal.js";
import { esc } from "./text.js";

function latestMerge(record, snapshot) {
  const attempts = record?.merge_intents?.filter((intent) => intent.request.snapshot_id === snapshot.id) || [];
  return attempts.find((intent) => intent.state === "running") || attempts.at(-1);
}

function activeDecision(status, intent, snapshot) {
  const revision = `Revision ${snapshot.number}`;
  if (intent?.state === "running") return [ICON_CLOCK, "Merge in progress", "Waiting for Git results."];
  if (intent?.state === "failed") return [ICON_TRIANGLE_ALERT, "Merge failed", "Check the saved Git results below."];
  if (intent?.state === "interrupted") return [ICON_TRIANGLE_ALERT, "Merge interrupted", "Check the saved Git results before retrying."];
  if (status === "approved") return [ICON_CHECK, "Approved", `${revision} is approved and waiting to merge.`];
  if (status === "changes_requested") return [ICON_TRIANGLE_ALERT, "Changes requested", `${revision} needs changes before approval.`];
  return [ICON_GIT_MERGE, "Review required", `${revision} is waiting for a verdict.`];
}

function decisionText({ review, snapshot, support, record, terminal }) {
  const status = review.pull_request?.status;
  if (status === "merged") return [ICON_GIT_MERGE, "Merged", "The reviewed changes are in the base branches."];
  if (status === "rejected" && support.reject) return [ICON_X, "Rejected", "The review ended without merging."];
  if (status === "closed" || terminal) return [ICON_X, "Closed", "This review is read-only."];
  if (snapshot.id !== review.snapshots.at(-1).id) {
    return [ICON_CLOCK, `Revision ${snapshot.number}`, "Choose the latest revision in Files changed to submit a verdict."];
  }
  return activeDecision(status, latestMerge(record, snapshot), snapshot);
}

// Assignment names a reviewer; the human user can always decide as well.
function reviewerNote({ task, support, terminal }) {
  if (terminal) return "";
  if (!support.comments || !support.pullRequests) return "Read-only on this device.";
  const id = task.assignee?.agent_id;
  if (!id) return "";
  return `@${task.identities?.[id]?.name || id} is assigned. You can also decide this review.`;
}

function decisionHtml(state) {
  const [icon, title, detail] = decisionText(state);
  const note = reviewerNote(state);
  return `${icon}<div><strong>${esc(title)}</strong><p>${esc(detail)}${note ? " " + esc(note) : ""}</p></div>`;
}

const dialog = modalDialogHtml(`<header><h3>Review changes</h3><button type="button" class="btn" aria-label="Close review dialog" data-review-dialog-close>${ICON_X}</button></header>`,
  { className: "task-review-dialog" });

export function mountReviewDecision({ decisionHost, trigger, feedbackHost }) {
  decisionHost.classList.add("task-review-decision");
  decisionHost.innerHTML = `<div class="task-review-decision-state" role="status"></div>
    <button type="button" class="btn" data-review-open-drafts aria-haspopup="dialog" hidden></button>
    <div data-review-verdict-host></div><div data-review-git-actions></div>`;
  const heading = decisionHost.firstElementChild;
  const verdictHost = decisionHost.querySelector("[data-review-verdict-host]");
  const gitHost = decisionHost.querySelector("[data-review-git-actions]");
  const drafts = decisionHost.querySelector("[data-review-open-drafts]");
  const home = feedbackHost.parentNode;
  let modal = null;
  let snapshotId;
  let rendered;
  let disposed = false;
  feedbackHost.hidden = true;
  trigger.setAttribute("aria-haspopup", "dialog");
  trigger.onclick = () => show(trigger);
  drafts.onclick = () => show(drafts);

  function show(origin) {
    if (modal || disposed) return;
    const current = openModal({ dialogHtml: dialog, trap: true, initialFocus: "[data-review-dialog-close]",
      onClose: () => {
        if (modal !== current) return;
        restore();
        if (origin?.isConnected) origin.focus({ preventScroll: true });
      } });
    modal = current;
    modal.body.setAttribute("aria-label", "Review changes");
    modal.body.querySelector("[data-review-dialog-close]").onclick = modal.close;
    modal.body.append(feedbackHost, verdictHost);
    feedbackHost.hidden = false;
    modal.admitFocus();
  }

  function restore() {
    modal = null;
    feedbackHost.hidden = true;
    home.append(feedbackHost);
    gitHost.before(verdictHost);
  }

  // A jump must reveal the real diff immediately and leave keyboard focus
  // with the requested line or its editor, even during a closing animation.
  function detach() {
    if (!modal) return;
    modal.setVisible(false);
    void modal.close();
    restore();
  }

  function updateActions({ snapshot, support, terminal }, pr) {
    const hasFeedback = pr && support.comments;
    const next = snapshot?.id;
    if (!hasFeedback || snapshotId !== next) {
      detach();
      drafts.hidden = true;
    }
    snapshotId = next;
    trigger.hidden = !hasFeedback || terminal;
    verdictHost.hidden = trigger.hidden || !support.pullRequests;
  }

  function update(state) {
    const { review, snapshot } = state;
    const pr = review?.mode === "pull_request" && snapshot;
    updateActions(state, pr);
    const status = review?.pull_request?.status || "";
    if (decisionHost.dataset.reviewDisposition !== status) decisionHost.dataset.reviewDisposition = status;
    const html = pr ? decisionHtml(state) : "";
    heading.hidden = !html;
    if (html !== rendered) heading.innerHTML = rendered = html;
    decisionHost.hidden = !html && !gitHost.textContent.trim();
  }

  function showDrafts({ count, summary, pending, error }) {
    drafts.hidden = !count && !summary && !pending && !error;
    drafts.textContent = error ? "Review failed · View saved review" : pending ? "Submission pending" :
      count ? `View ${count} pending ${count === 1 ? "comment" : "comments"}` : "View saved summary";
  }

  return {
    feedbackHost, verdictHost, gitHost, update, closeDialog: detach,
    feedbackOptions: {
      onFeedbackState: showDrafts,
      onFallbackComposer: () => show(document.activeElement),
      onDraftJump: detach,
      onSubmitted: () => modal?.close(),
    },
    dispose() {
      disposed = true;
      detach();
      trigger.onclick = drafts.onclick = null;
    },
  };
}
