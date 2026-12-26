// The editor, its tray and any reply stay mounted. Only the contents of the
// glass row change, so a later cache update can give the same draft back.
import { composerExpansionOf } from "./composerExpansion.js";
import { motionTiming } from "./motionTokens.js";
import { notifyError } from "./notify.js";
import { createTaskReviewRepository, reviewFailure } from "./taskReviewCache.js";
import { canReviewOperation } from "./taskReviewSupport.js";
import { isPullRequestTask, taskCommentRestriction, taskStatus } from "./trackerModel.js";

const noticeHtml = `<div class="task-comment-terminal" data-task-comment-restriction hidden>
  <p tabindex="-1"><span data-task-comment-terminal></span><span data-draft-kept hidden> Draft kept.</span></p>
  <button class="btn mini" type="button" data-task-comment-status hidden></button>
</div>`;

function actionLabel(task, support) {
  if (!isPullRequestTask(task)) return "Change status";
  return taskStatus(task) === "closed" && Number.isSafeInteger(task.review_summary.version)
    && canReviewOperation(support, "reopen") ? "Reopen review" : "";
}

// Measure the whole form as well as the row. The tray can disappear with
// the field, and its height counts toward the timeline's bottom clearance.
function shape(form, box) {
  return {
    form: getComputedStyle(form).height, box: getComputedStyle(box).height,
    radius: getComputedStyle(box).borderRadius,
  };
}

function morph(form, box, before) {
  const timing = { ...motionTiming("panel", form.ownerDocument), id: "task-comment-status" };
  if (!timing.duration || !box.animate) return;
  const after = shape(form, box);
  if (before.form !== after.form) form.animate({ height: [before.form, after.form] }, timing);
  box.animate({
    height: [before.box, after.box], borderRadius: [before.radius, after.radius],
    opacity: [0.35, 1],
  }, timing);
}

export function mountTaskCommentStatus(field, state, { readOnly, reviewSupport, openStatus, refresh }) {
  const form = field.form;
  const box = field.closest(".composer");
  box.insertAdjacentHTML("beforeend", noticeHtml);
  const notice = box.querySelector("[data-task-comment-restriction]");
  const message = notice.querySelector("[data-task-comment-terminal]");
  const draft = notice.querySelector("[data-draft-kept]");
  const button = notice.querySelector("button");
  const live = form.ownerDocument.createElement("span");
  live.className = "sr-only";
  live.setAttribute("role", "status");
  live.dataset.commentAnnouncement = "";
  form.append(live);
  let previous;

  button.onclick = async () => {
    const { task, deviceId, projectId, taskId, callRpc } = state;
    if (button.hidden || readOnly()) return;
    if (!isPullRequestTask(task)) return openStatus(button);
    button.disabled = true;
    try {
      const repository = createTaskReviewRepository({ deviceId, projectId, taskId, callRpc, active: () => !state.disposed });
      await repository.mutate("reopen", { expected_version: task.review_summary.version });
      if (!state.disposed) await refresh();
    } catch (error) {
      if (!state.disposed) notifyError("Could not reopen the review", reviewFailure(error));
    } finally {
      button.disabled = false;
    }
  };

  function followFocus(finished) {
    if (finished) return button.hidden ? message.parentElement : button;
    return box.querySelector(".composer-voice:not([hidden])") || field;
  }

  function paintNotice(text, hasDraft) {
    const label = text && !readOnly() ? actionLabel(state.task, reviewSupport()) : "";
    if (button.textContent !== label) button.textContent = label;
    button.hidden = !label;
    draft.hidden = !hasDraft;
  }

  function interruptMotion() {
    for (const node of [form, box, field]) {
      for (const effect of node.getAnimations?.() || []) {
        if (effect.id === "task-comment-status" || effect.id === "is-expanded") effect.cancel();
      }
    }
  }

  function ownsFocus() {
    const focused = form.ownerDocument.activeElement;
    return form.contains(focused) && (box.contains(focused) || focused.closest(".composer-previews, .composer-reply"));
  }

  function moveFocusAndAnnounce(text, follow, announce) {
    const target = follow ? followFocus(Boolean(text)) : null;
    target?.focus({ preventScroll: true });
    // A focused notice already reads its own words.
    if (announce) live.textContent = target === message.parentElement ? "" : text || "Comments are open again.";
  }

  return function sync(hasDraft) {
    if (!state.task) return;
    const text = taskCommentRestriction(state.task);
    if (text === previous) {
      if (text) paintNotice(text, hasDraft);
      return;
    }
    const before = previous !== undefined && shape(form, box);
    const follow = ownsFocus();
    previous = text;
    interruptMotion();
    paintNotice(text, hasDraft);
    form.classList.toggle("is-finished", Boolean(text));
    notice.hidden = !text;
    message.textContent = text;
    if (!text) composerExpansionOf(field)?.fit();
    moveFocusAndAnnounce(text, follow, before);
    if (before) morph(form, box, before);
  };
}
