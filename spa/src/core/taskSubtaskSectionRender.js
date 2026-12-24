import { esc } from "./text.js";
import { subtaskAskReasonHtml } from "./taskSubtaskAskRender.js";
import { alertsAt, hasAlerts, NO_ALERTS } from "./attentionBubble.js";
import { unreadBubbleHtml } from "./taskUnread.js";
import { isReviewChild } from "./taskSubtaskUnread.js";
import { modalDialogHtml } from "./modal.js";
import { fieldTraits } from "./fieldTraits.js";
import { hashFromRoute } from "./router.js";
import { taskStatus } from "./trackerModel.js";
import { numberHtml, statusChipHtml } from "./trackerChips.js";

export { isReviewChild };

export const isDoneSubtask = (task) => taskStatus(task) === "done";
const SUBTASK_FILTER_LABELS = { open: "Open", done: "Done", closed: "Closed", later: "Later" };
export const subtaskFilterLabel = (filter) => SUBTASK_FILTER_LABELS[filter];
export function subtaskFilter(task) {
  const status = taskStatus(task);
  if (status === "closed") return status;
  if (task.later === true) return "later";
  return status === "done" ? status : "open";
}

export function subtaskLists(children) {
  const lists = { open: [], done: [], closed: [], later: [] };
  for (const child of children) {
    if (isReviewChild(child)) continue;
    lists[subtaskFilter(child)].push(child);
  }
  return lists;
}

export const subtaskHref = (place, taskId) => hashFromRoute({ name: "trackerTask", ...place, taskId });

const PLACE_ACTIONS = Object.freeze({
  required: [["later", "Mark later"], ["detach", "Detach"]],
  later: [["promote", "Promote"], ["detach", "Detach"]],
  nested: [],
});

const actionHtml = (child, [action, label], pending) =>
  `<button class="btn mini" type="button" data-subtask-place="${action}" data-subtask-id="${esc(child.id)}"
      aria-label="${esc(label)} #${esc(child.number)}"${pending ? " disabled" : ""}>${esc(label)}</button>`;

function subtaskUnreadBadge(count, { personal = false, showUnit = false, description = "", alerts = NO_ALERTS } = {}) {
  if (!count && !hasAlerts(alerts)) return "";
  const attribute = personal ? "data-subtask-own-unread" : "data-subtask-rollup-unread";
  return `<span ${attribute}>${unreadBubbleHtml(count, { showUnit, description, alerts })}</span>`;
}

/** A child's own bubble, and the one of what is beneath it. An open alert
 *  stands on the child's link, whichever number it wears. */
function subtaskUnreadHtml(unread, ask, alerts) {
  if (hasAlerts(alerts)) return { link: subtaskUnreadBadge(0, { alerts }), ask: "" };
  if (!unread) return { link: "", ask: "" };
  const { total, own, finished } = unread;
  const ownHtml = subtaskUnreadBadge(own, {
    personal: finished, showUnit: Boolean(ask), description: finished ? "on this finished task" : "",
  });
  if (ask) {
    const nested = finished ? 0 : total - own;
    return { link: subtaskUnreadBadge(nested, { description: "in sub-tasks" }), ask: ownHtml };
  }
  return { link: finished ? ownHtml : subtaskUnreadBadge(total), ask: "" };
}

/** One child: its number and title open its page; its column; its actions. */
export function subtaskRowHtml(child, { place, columns, list, pending = false, ask = null, unread }) {
  const badges = subtaskUnreadHtml(unread, ask, alertsAt(place.deviceId, "task", child.id));
  return `<li class="task-subtask-row" data-subtask-row="${esc(child.id)}">
    <a class="task-subtask-link" href="${esc(subtaskHref(place, child.id))}">${numberHtml(child)}<span class="task-subtask-title" title="${esc(child.title)}">${esc(child.title)}</span>${badges.link}</a>
    ${statusChipHtml(columns, taskStatus(child))}
    <span class="task-subtask-actions">${PLACE_ACTIONS[list].map((action) => actionHtml(child, action, pending)).join("")}</span>
    <div class="task-subtask-ask-context"${ask ? "" : " hidden"}>${ask ? subtaskAskReasonHtml(ask) + badges.ask : ""}</div>
  </li>`;
}

export const subtaskStripHtml = () => `<section class="task-subtasks" data-subtasks-strip aria-labelledby="task-subtasks-heading" hidden>
  <div class="task-subtasks-head" data-subtasks-head>
    <h2 id="task-subtasks-heading">Sub-tasks</h2>
    <div class="task-subtasks-progress">
      <progress aria-label="Sub-task progress" max="1" value="0"></progress>
      <span class="task-progress-count" aria-hidden="true"></span>
    </div>
    <span data-subtasks-unread></span>
    <span class="task-subtasks-more" data-subtasks-more aria-live="polite" hidden></span>
    <button class="btn mini" type="button" data-subtasks-show aria-haspopup="dialog">Show all</button>
  </div>
  <ul class="subtask-ask-list" data-subtask-strip-asks hidden></ul>
</section>`;

const filterTab = (filter) => `<button type="button" role="tab" id="task-subtasks-tab-${filter}" data-subtasks-filter="${filter}"
    aria-controls="task-subtasks-panel" aria-selected="false" tabindex="-1">${subtaskFilterLabel(filter)} <span data-subtasks-filter-count>0</span><span data-subtasks-filter-unread hidden></span></button>`;

const subtaskDialogHtml = (title, contents) => modalDialogHtml(`<header class="task-subtasks-sheet-head">
  <h2 id="task-subtasks-sheet-title">${title}</h2>
  <button class="btn mini" type="button" data-subtasks-close>Close</button>
</header>
${contents}`, { className: "task-subtasks-sheet", labelledBy: "task-subtasks-sheet-title" });

export const subtaskAsksSheetHtml = () => subtaskDialogHtml("Sub-tasks that need you", `
  <div class="task-subtasks-scroll">
    <ul class="subtask-ask-list" data-subtasks-ask-list></ul>
  </div>`);

export const subtaskSheetHtml = () => subtaskDialogHtml("Sub-tasks", `<div class="task-subtasks-tabs" role="tablist" aria-label="Filter sub-tasks">${Object.keys(SUBTASK_FILTER_LABELS).map(filterTab).join("")}</div>
<div class="task-subtasks-scroll" data-subtasks-scroll>
  <div id="task-subtasks-panel" role="tabpanel" aria-labelledby="task-subtasks-tab-open">
    <ul class="task-subtask-list" data-subtasks-list></ul>
    <p class="sub task-subtasks-empty" data-subtasks-empty hidden></p>
    <div class="task-subtasks-nested" data-subtasks-nested hidden>
      <h3>Nested sub-tasks with unread</h3>
      <ul class="task-subtask-list" data-subtasks-nested-list></ul>
    </div>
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

function parentBreadcrumbContents(task, context) {
  const parent = task?.parent;
  if (context.subtaskSupport?.subtasks !== true || !parent?.id) return "";
  const place = { deviceId: context.deviceId, projectId: context.projectId };
  return `<a href="${esc(subtaskHref(place, parent.id))}">${numberHtml(parent)}<span class="task-breadcrumb-title">${esc(parent.title || "")}</span></a><span class="task-breadcrumb-sep" aria-hidden="true">›</span>`;
}

/** Where a sub-task sits, from the cached `parent` digest on its detail. */
export function parentBreadcrumbHtml(task, context = {}) {
  const parent = parentBreadcrumbContents(task, context);
  return parent ? `<nav class="task-page-breadcrumb" aria-label="Parent task">${parent}</nav>` : "";
}

export function compactTaskBreadcrumbContents(task, context) {
  return `${parentBreadcrumbContents(task, context)}<span aria-current="page">${numberHtml(task)}</span>`;
}
