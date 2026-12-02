// A parent's card: how far its sub-tasks got, and a disclosure that opens
// its direct children in place (Sub-tasks Plan 3.2–3.6, #1224).
//
// Pure: HTML in, no DOM, no app imports. Drawn only once the cached greeting
// says the bridge lists sub-tasks; an old bridge keeps today's card.

import { esc } from "./text.js";
import { numberHtml, statusChipHtml } from "./trackerChips.js";
import { subtaskProgress } from "./trackerSubtaskProgress.js";

export const barHtml = ({ done, required }) =>
  `<div class="task-progress"><span class="task-progress-track" role="progressbar"
      aria-valuemin="0" aria-valuemax="${required}" aria-valuenow="${done}"
      aria-valuetext="${done} of ${required} sub-tasks done"><span class="task-progress-fill"
      style="width:${Math.round((done / required) * 100)}%"></span></span><span class="task-progress-count">${done} of ${required}</span></div>`;

const factHtml = (kind, words) => (words ? `<span class="task-subtask-${kind}">${esc(words)}</span>` : "");

const factsHtml = (progress) => {
  const facts = factHtml("hint", progress.hint) + factHtml("review", progress.review) + factHtml("asks", progress.asks);
  return facts ? `<div class="task-subtask-facts">${facts}</div>` : "";
};

export const subtaskProgressHtml = (progress) =>
  `${progress.bar ? barHtml(progress.bar) : ""}${factHtml("note", progress.doneNote)}${factsHtml(progress)}`;

const childHtml = (child, { columns, href }) =>
  `<li><a class="task-subtask-link" href="${esc(href(child))}">${numberHtml(child)}<span class="task-subtask-title">${esc(child.title)}</span></a>${statusChipHtml(columns, child.status)}${child.later === true ? `<span class="task-subtask-later">Later</span>` : ""}</li>`;

// No rows while the counts name children: the list just has not been read.
const noChildrenHtml = (progress) => (progress.counted ? "" : `<li class="task-subtask-empty">No sub-tasks yet</li>`);

const childrenHtml = (listId, children, progress, context) =>
  `<ul class="task-card-children" id="${esc(listId)}">${children.length
    ? children.map((child) => childHtml(child, context)).join("")
    : noChildrenHtml(progress)}</ul>`;

const disclosureHtml = (task, expanded, listId) =>
  `<button class="task-subtask-toggle" type="button" data-subtasks-toggle="${esc(task.id)}"
      aria-expanded="${expanded}" aria-controls="${esc(listId)}">Sub-tasks</button>`;

/** The section under a parent's title, or nothing for a task without
 *  children or against a bridge that does not list them. */
export function subtaskCardHtml(task, context) {
  if (context.subtaskSupport?.listSubtasks !== true) return "";
  const progress = subtaskProgress(task);
  if (!progress) return "";
  const expanded = context.subtasksExpanded?.(task.id) === true;
  const listId = `task-subtasks-${task.id}`;
  return `<div class="task-card-subtasks">${subtaskProgressHtml(progress)}${disclosureHtml(task, expanded, listId)}${expanded ? childrenHtml(listId, context.subtaskChildren?.(task.id) || [], progress, context) : ""}</div>`;
}
