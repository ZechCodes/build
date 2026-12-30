import { esc } from "./text.js";
import { subtaskAskReasonHtml } from "./taskSubtaskAskRender.js";
import { alertsAt, hasAlerts } from "./attentionBubble.js";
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
  folded: [],
});

const actionHtml = (child, [action, label], pending) =>
  `<button class="btn mini" type="button" data-subtask-place="${action}" data-subtask-id="${esc(child.id)}"
      aria-label="${esc(label)} #${esc(child.number)}"${pending ? " disabled" : ""}>${esc(label)}</button>`;

function subtaskUnreadBadge(count, { personal, key, ...options }) {
  const attribute = personal ? "data-subtask-own-unread" : "data-subtask-rollup-unread";
  const badge = unreadBubbleHtml(count, { ...options, key });
  return badge ? `<span ${attribute}>${badge}</span>` : "";
}

/** A finished child carries only its own unread. The older mention row
 *  splits its own number from the roll-up beside the link. */
function subtaskUnreadHtml(child, unread, ask, alerts) {
  const { total = 0, own = 0, finished = false } = unread || {};
  const key = `subtask:${child.id}`;
  const personal = { personal: finished, description: finished ? "on this finished task" : "" };
  if (ask && !hasAlerts(alerts)) {
    return {
      link: subtaskUnreadBadge(finished ? 0 : total - own, { key, description: "in sub-tasks" }),
      ask: subtaskUnreadBadge(own, { ...personal, showUnit: true, key: `mention:${child.id}` }),
    };
  }
  return { link: subtaskUnreadBadge(finished ? own : total, { ...personal, alerts, key }), ask: "" };
}

/** One child: its number and title open its page; its column; its actions. */
export function subtaskRowHtml(child, { place, columns, list, pending = false, ask = null, unread, alerts }) {
  const badges = subtaskUnreadHtml(child, unread, ask, alerts ?? alertsAt(place.deviceId, "task", child.id));
  const status = taskStatus(child);
  const chip = status ? statusChipHtml(columns, status) : "";
  const folded = list === "folded";
  return `<li class="task-subtask-row" data-subtask-row="${esc(child.id)}">
    <a class="task-subtask-link" href="${esc(subtaskHref(place, child.id))}">${numberHtml(child)}<span class="task-subtask-title" title="${esc(child.title)}">${esc(child.title)}</span>${badges.link}${folded ? chip : ""}</a>
    ${folded ? "" : chip}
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
  <ul class="task-subtask-list" data-subtask-strip-alerts hidden></ul>
  <ul class="subtask-ask-list" data-subtask-strip-asks hidden></ul>
</section>`;

const filterTab = (filter) => `<button type="button" role="tab" id="task-subtasks-tab-${filter}" data-subtasks-filter="${filter}"
    aria-controls="task-subtasks-panel" aria-selected="false" tabindex="-1">${subtaskFilterLabel(filter)} <span data-subtasks-filter-count>0</span><attention-pill data-subtasks-filter-unread hidden></attention-pill></button>`;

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
