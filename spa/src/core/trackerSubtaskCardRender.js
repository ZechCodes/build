// A parent's card: how far its sub-tasks got, and a disclosure that opens
// its direct children in place (Sub-tasks Plan 3.2–3.6, #1224).
//
// Pure: HTML in, no DOM, no app imports.

import { taskStatus } from "./trackerModel.js";
import { esc } from "./text.js";
import { numberHtml, statusChipHtml } from "./trackerChips.js";
import { subtaskProgress } from "./trackerSubtaskProgress.js";
import { taskProgressRowsHtml } from "./trackerTaskProgressRender.js";

const factHtml = (kind, words) => (words ? `<span class="task-subtask-${kind}">${esc(words)}</span>` : "");

const factsHtml = (progress) => {
  const facts = factHtml("hint", progress.hint) + factHtml("review", progress.review) + factHtml("asks", progress.asks);
  return facts ? `<div class="task-subtask-facts">${facts}</div>` : "";
};

export function subtaskProgressHtml(task, progress) {
  const rows = taskProgressRowsHtml(task, progress?.bar);
  return progress ? rows + factHtml("note", progress.doneNote) + factsHtml(progress) : rows;
}

const childHtml = (child, { columns, href }) =>
  `<li><a class="task-subtask-link" href="${esc(href(child))}">${numberHtml(child)}<span class="task-subtask-title">${esc(child.title)}</span></a>${statusChipHtml(columns, taskStatus(child))}${child.later === true ? `<span class="task-subtask-later">Later</span>` : ""}</li>`;

// No rows while the counts name children: the list just has not been read.
const noChildrenHtml = (hasChildren) => (hasChildren ? "" : `<li class="task-subtask-empty">No sub-tasks yet</li>`);

const childrenHtml = (listId, children, hasChildren, context) =>
  `<ul class="task-card-children" id="${esc(listId)}">${children.length
    ? children.map((child) => childHtml(child, context)).join("")
    : noChildrenHtml(hasChildren)}</ul>`;

const disclosureHtml = (task, expanded, listId) =>
  `<button class="task-subtask-toggle" type="button" data-subtasks-toggle="${esc(task.id)}"
      aria-expanded="${expanded}" aria-controls="${esc(listId)}">Sub-tasks</button>`;

/** Progress under the card title, with a disclosure for cached sub-task facts. */
export function subtaskCardHtml(task, context) {
  const progress = context.subtaskSupport?.listSubtasks === true ? subtaskProgress(task, context.activeChildAsks?.get(task.id) ?? 0) : null;
  const content = subtaskProgressHtml(task, progress);
  if (!content && !progress) return "";
  return `<div class="task-card-subtasks">${content}${progress ? subtaskDisclosureHtml(task, progress, context) : ""}</div>`;
}

function subtaskDisclosureHtml(task, progress, context) {
  const expanded = context.subtasksExpanded?.(task.id) === true;
  const listId = `task-subtasks-${task.id}`;
  const hasChildren = progress.counted || task.progress?.subtasks?.total > 0;
  const children = expanded ? childrenHtml(listId, context.subtaskChildren?.(task.id) || [], hasChildren, context) : "";
  return disclosureHtml(task, expanded, listId) + children;
}
