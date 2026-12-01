// The task page's Sub-tasks section (Sub-tasks Plan 3.4.3, #1228): required
// children first, then Later collapsed, then the reviews row; Add sub-task;
// and per row Mark later / Promote / Detach. Also the parent breadcrumb at
// the head of a sub-task's page (3.4.4).
//
// The section is a frame painted once per mount and filled in place
// (core/taskSubtasksPage.js), so the rows here are keyed and the form's field
// is never stood up again under the reader.
//
// Pure: HTML in, no DOM, no app imports.

import { esc } from "./text.js";
import { fieldTraits } from "./fieldTraits.js";
import { hashFromRoute } from "./router.js";
import { numberHtml, statusChipHtml } from "./trackerChips.js";

/** A child the row marks as a review (opened with `open_review`
 *  `for_task_id`): a stage on its parent, not a step (3.5.3). A child that
 *  only wears the `review` label is a required sub-task (3.5.2). */
export const isReviewChild = (task) => Boolean(task?.review_summary || task?.legacy_review);

/** The section's two lists, by number, reviews left to the reviews row. */
export function subtaskLists(children) {
  const steps = (children || []).filter((child) => !isReviewChild(child));
  return {
    required: steps.filter((child) => child.later !== true),
    later: steps.filter((child) => child.later === true),
  };
}

const taskHref = (place, taskId) => hashFromRoute({ name: "trackerTask", deviceId: place.deviceId, projectId: place.projectId, taskId });

const PLACE_ACTIONS = Object.freeze({
  required: [["later", "Mark later"], ["detach", "Detach"]],
  later: [["promote", "Promote"], ["detach", "Detach"]],
});

const actionHtml = (child, [action, label], pending) =>
  `<button class="btn mini" type="button" data-subtask-place="${action}" data-subtask-id="${esc(child.id)}"
      aria-label="${esc(label)} #${esc(child.number)}"${pending ? " disabled" : ""}>${esc(label)}</button>`;

/** One child: its number and title open its page; its column; its actions. */
export function subtaskRowHtml(child, { place, columns, list, pending = false }) {
  return `<li class="task-subtask-row" data-subtask-row="${esc(child.id)}">
    <a class="task-subtask-link" href="${esc(taskHref(place, child.id))}">${numberHtml(child)}<span class="task-subtask-title">${esc(child.title)}</span></a>
    ${statusChipHtml(columns, child.status)}
    <span class="task-subtask-actions">${PLACE_ACTIONS[list].map((action) => actionHtml(child, action, pending)).join("")}</span>
  </li>`;
}

export const SUBTASK_TITLE_ID = "task-subtask-title";

export const subtaskSectionFrameHtml = () => `<section class="task-subtasks" aria-labelledby="task-subtasks-heading">
  <div class="task-subtasks-head">
    <h2 id="task-subtasks-heading">Sub-tasks</h2>
    <div class="task-subtasks-progress" data-subtasks-progress></div>
  </div>
  <ul class="task-subtask-list" data-subtasks-required></ul>
  <p class="sub task-subtasks-empty" data-subtasks-empty hidden>No sub-tasks yet.</p>
  <details class="task-subtasks-later" data-subtasks-later hidden>
    <summary>Later <span class="task-subtasks-later-count" data-subtasks-later-count></span></summary>
    <ul class="task-subtask-list" data-subtasks-later-list></ul>
  </details>
  <div class="task-subtasks-reviews" data-subtasks-reviews></div>
  <form class="task-subtask-add" data-subtask-add>
    <label class="sr-only" for="${SUBTASK_TITLE_ID}">New sub-task title</label>
    <input id="${SUBTASK_TITLE_ID}" type="text" ${fieldTraits("line")} placeholder="Break this down: a sub-task title" data-subtask-title>
    <button class="btn mini" type="submit" data-subtask-submit>Add sub-task</button>
  </form>
  <p class="sub task-subtasks-error" data-subtasks-error role="status" hidden></p>
</section>`;

/** Where a sub-task sits, from the cached `parent` digest on its detail. */
export function parentBreadcrumbHtml(task, context = {}) {
  const parent = task?.parent;
  if (context.subtaskSupport?.subtasks !== true || !parent?.id) return "";
  const place = { deviceId: context.deviceId, projectId: context.projectId };
  return `<nav class="task-page-breadcrumb" aria-label="Parent task">
      <a href="${esc(taskHref(place, parent.id))}">${numberHtml(parent)}<span class="task-breadcrumb-title">${esc(parent.title || "")}</span></a>
      <span class="task-breadcrumb-sep" aria-hidden="true">›</span>
    </nav>`;
}
