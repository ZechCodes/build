// A search result has a full-width title and a separate assignee button.
// The title link stretches over the row, with the button above it.

import { taskStatus } from "./trackerModel.js";
import { esc } from "./text.js";
import { actorHref } from "./trackerIdentity.js";
import { actorName } from "./trackerLineWords.js";
import { taskBubbleHtml } from "./taskUnread.js";
import { taskReviewSummaryHtml, taskReviewSummaryFor } from "./taskReviewSummaryRender.js";
import {
  ageHtml,
  assignPressLabel,
  numberHtml,
  priorityMarkHtml,
  rowAssigneeHtml,
  reviewerWords,
  rowLabelsHtml,
  statusChipHtml,
  taskStalledHtml,
} from "./trackerChips.js";

/**
 * Line two, in the order the maintainer asked for it, quietly (#45).
 *
 * The same facts in the same order; what changed is how much each one weighs.
 * The column is the one chip and the only thing on the row with a background.
 * The age is dim. The labels are small muted words spaced apart rather than a
 * row of pills, three of them and a count for the rest. The holder is dim and
 * is still the press it was. The priority left this line entirely — it is a
 * mark before the title now, and only when it is pressing.
 *
 * Anything with nothing to say is left out rather than drawn empty — a stamp
 * that does not parse, a task with no labels — and what is left is spaced,
 * not punctuated: the gap between two of them is the separator.
 */
const factsHtml = (task, columns, nowMs, reading) =>
  [
    statusChipHtml(columns, taskStatus(task), reviewerWords(task, reading)),
    taskStalledHtml(task),
    taskReviewSummaryHtml(taskReviewSummaryFor(task, reading.reviewFacts?.get(task.id)), reading.reviewSupport),
    ageHtml(task.updated_at, nowMs),
    rowLabelsHtml(task.labels),
  ]
    .filter(Boolean)
    .join("");

/**
 * One row.
 *
 * The whole row opens the task and the press on line two opens the picker.
 * Both are real controls — the row is a link so a middle-click and a copied
 * address work, and the press is a button so the keyboard reaches the one
 * action that starts an agent.
 *
 * Line one is `#12 Title` with, at most, one more thing on it: the mark a
 * pressing priority wears, between the two. It sits there rather than among
 * the facts because it says how to READ the title, and the eye going down a
 * column of titles meets it on the way in (#45). A watched task with unread
 * wears its bubble at the line's end, where the inbox's rows wear theirs
 * (#104). `unreadOf` is the pane's count, which reads the cached timeline.
 */
export const taskRowHtml = (task, { columns, href, nowMs = Date.now(), unreadOf, alertsOf, ...context }) => {
  const reading = { ...context, identities: task.identities || {} };
  const assigneeHref = task.assignee && actorHref(task.assignee, reading);
  const assignButton = `<button class="task-assign" type="button" data-task-assign="${esc(task.id)}" aria-label="${esc(assignPressLabel(task, reading))}" title="Assign this task">${assigneeHref ? "Change" : rowAssigneeHtml(task.assignee, reading)}</button>`;
  const assignee = assigneeHref
    ? `<span class="task-assignee-entry"><a class="task-assignee-link" href="${esc(assigneeHref)}" title="${esc(actorName(task.assignee, reading))}">${rowAssigneeHtml(task.assignee, reading)}</a>${assignButton}</span>`
    : assignButton;
  return (
  `<li class="task-row" data-task="${esc(task.id)}">
    <a class="task-row-open" data-task-search-result href="${esc(href(task))}">${numberHtml(task)}${priorityMarkHtml(task.priority)}<span class="task-title">${esc(task.title)}</span><span class="task-row-attention">${taskBubbleHtml(task, unreadOf, alertsOf)}</span></a>
    <span class="task-row-facts">${factsHtml(task, columns, nowMs, reading)}${assignee}</span>
  </li>`);
};
