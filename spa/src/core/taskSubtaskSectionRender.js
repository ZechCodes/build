import { esc } from "./text.js";
import { subtaskAskReasonHtml } from "./taskSubtaskAskRender.js";
import { unreadBubbleHtml } from "./taskUnread.js";
import { modalDialogHtml } from "./modal.js";
import { fieldTraits } from "./fieldTraits.js";
import { hashFromRoute } from "./router.js";
import { numberHtml, statusChipHtml } from "./trackerChips.js";

/** A child the row marks as a review (opened with `open_review`
 *  `for_task_id`): a stage on its parent, not a step (3.5.3). A child that
 *  only wears the `review` label is a required sub-task (3.5.2). */
export const isReviewChild = (task) => Boolean(task?.review_summary || task?.legacy_review);

export const SUBTASK_FILTERS = ["open", "done", "later"];
export const isDoneSubtask = (task) => task.status === "done" || task.state === "closed";

export function subtaskLists(children) {
  const lists = { open: [], done: [], later: [] };
  for (const child of children) {
    if (isReviewChild(child)) continue;
    const filter = child.later === true ? "later" : isDoneSubtask(child) ? "done" : "open";
    lists[filter].push(child);
  }
  return lists;
}

export const subtaskHref = (place, taskId) => hashFromRoute({ name: "trackerTask", ...place, taskId });

const PLACE_ACTIONS = Object.freeze({
  required: [["later", "Mark later"], ["detach", "Detach"]],
  later: [["promote", "Promote"], ["detach", "Detach"]],
});

const actionHtml = (child, [action, label], pending) =>
  `<button class="btn mini" type="button" data-subtask-place="${action}" data-subtask-id="${esc(child.id)}"
      aria-label="${esc(label)} #${esc(child.number)}"${pending ? " disabled" : ""}>${esc(label)}</button>`;

/** One child: its number and title open its page; its column; its actions. */
export function subtaskRowHtml(child, { place, columns, list, pending = false, ask = null }) {
  return `<li class="task-subtask-row" data-subtask-row="${esc(child.id)}">
    <a class="task-subtask-link" href="${esc(subtaskHref(place, child.id))}">${numberHtml(child)}<span class="task-subtask-title" title="${esc(child.title)}">${esc(child.title)}</span></a>
    ${statusChipHtml(columns, child.status)}
    <span class="task-subtask-actions">${PLACE_ACTIONS[list].map((action) => actionHtml(child, action, pending)).join("")}</span>
    <div class="task-subtask-ask-context"${ask ? "" : " hidden"}>${ask ? subtaskAskReasonHtml(ask) + unreadBubbleHtml(ask.unread, { showUnit: true }) : ""}</div>
  </li>`;
}

export const subtaskStripHtml = () => `<section class="task-subtasks" data-subtasks-strip aria-labelledby="task-subtasks-heading" hidden>
  <div class="task-subtasks-head" data-subtasks-head>
    <h2 id="task-subtasks-heading">Sub-tasks</h2>
    <div class="task-subtasks-progress">
      <progress aria-label="Sub-task progress" max="1" value="0"></progress>
      <span class="task-progress-count" aria-hidden="true"></span>
    </div>
    <span class="task-subtasks-more" data-subtasks-more aria-live="polite" hidden></span>
    <button class="btn mini" type="button" data-subtasks-show aria-haspopup="dialog">Show all</button>
  </div>
  <ul class="subtask-ask-list" data-subtask-strip-asks hidden></ul>
</section>`;

const filterLabel = (filter) => filter[0].toUpperCase() + filter.slice(1);
const filterTab = (filter) => `<button type="button" role="tab" id="task-subtasks-tab-${filter}" data-subtasks-filter="${filter}"
    aria-controls="task-subtasks-panel" aria-selected="false" tabindex="-1">${filterLabel(filter)} <span data-subtasks-filter-count>0</span></button>`;

const subtaskDialogHtml = (title, contents) => modalDialogHtml(`<header class="task-subtasks-sheet-head">
  <h2 id="task-subtasks-sheet-title">${title}</h2>
  <button class="btn mini" type="button" data-subtasks-close>Close</button>
</header>
${contents}`, { className: "task-subtasks-sheet", labelledBy: "task-subtasks-sheet-title" });

export const subtaskAsksSheetHtml = () => subtaskDialogHtml("Sub-tasks that need you", `
  <div class="task-subtasks-scroll">
    <ul class="subtask-ask-list" data-subtasks-ask-list></ul>
  </div>`);

export const subtaskSheetHtml = () => subtaskDialogHtml("Sub-tasks", `<div class="task-subtasks-tabs" role="tablist" aria-label="Filter sub-tasks">${SUBTASK_FILTERS.map(filterTab).join("")}</div>
<div class="task-subtasks-scroll" data-subtasks-scroll>
  <div id="task-subtasks-panel" role="tabpanel" aria-labelledby="task-subtasks-tab-open">
    <ul class="task-subtask-list" data-subtasks-list></ul>
    <p class="sub task-subtasks-empty" data-subtasks-empty hidden></p>
  </div>
  <ul class="subtask-ask-list" data-subtasks-extra-asks hidden></ul>
  <div class="task-subtasks-reviews" data-subtasks-reviews></div>
</div>
<footer class="task-subtasks-sheet-footer">
  <form class="task-subtask-add" data-subtask-add>
    <label class="sr-only" for="task-subtask-input">New sub-task title</label>
    <input id="task-subtask-input" type="text" ${fieldTraits("line")} placeholder="New sub-task title" data-subtask-title>
    <button class="btn mini" type="submit" data-subtask-submit>Add sub-task</button>
  </form>
  <p class="sub task-subtasks-error" data-subtasks-error role="status" hidden></p>
</footer>`);

/** Where a sub-task sits, from the cached `parent` digest on its detail. */
export function parentBreadcrumbHtml(task, context = {}) {
  const parent = task?.parent;
  if (context.subtaskSupport?.subtasks !== true || !parent?.id) return "";
  const place = { deviceId: context.deviceId, projectId: context.projectId };
  return `<nav class="task-page-breadcrumb" aria-label="Parent task">
      <a href="${esc(subtaskHref(place, parent.id))}">${numberHtml(parent)}<span class="task-breadcrumb-title">${esc(parent.title || "")}</span></a>
      <span class="task-breadcrumb-sep" aria-hidden="true">›</span>
    </nav>`;
}
