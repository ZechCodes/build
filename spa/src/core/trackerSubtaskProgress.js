// Dashboard and task-page progress from cached sub-task counts.

import { isFinished, taskStatus } from "./trackerModel.js";

const count = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** "Done · 1 required still open · 2 left for later": what a parent moved to
 *  Done still has open under it (3.2.2, 3.2.5). Nothing when nothing is. */
function doneNote(requiredOpen, laterOpen) {
  const parts = [];
  if (requiredOpen) parts.push(`${requiredOpen} required still open`);
  if (laterOpen) parts.push(`${laterOpen} left for later`);
  return parts.length ? ["Done", ...parts].join(" · ") : "";
}

/** A review child is a stage on its parent, not a step in the count (3.5.3).
 *  The row carries how many are open, not their verdicts. */
const reviewWords = (reviews) => (reviews === 1 ? "Review open" : reviews ? `${reviews} reviews open` : "");

/** Every required child is Done and the parent is not yet (3.3.2). */
const hintWords = (finished, required, done) => (!finished && required && done === required ? "Sub-tasks done" : "");

const asksWords = (asks) => (asks ? `${plural(asks, "question", "questions")} for you` : "");

/**
 * The parent's progress, or null for a task with no children. Every field is
 * the words or numbers a row draws, empty when it draws nothing:
 *
 *   bar/count  required children Done out of required, when there are any
 *   doneNote   the parent is Done with children still open
 *   hint       every required child is Done and the parent is not yet (3.3.2)
 *   review     the review children still open
 *   asks       children waiting on the user's answer (3.6.3)
 */
export function subtaskProgress(task, activeAsks) {
  const counts = task?.subtasks;
  if (!counts || typeof counts !== "object") return null;
  const required = count(counts.required);
  const done = Math.min(count(counts.required_done), required);
  const doneStatus = taskStatus(task) === "done";
  const finished = isFinished(task);
  const asks = finished ? 0 : count(activeAsks ?? counts.asks_open);
  return {
    bar: required ? { done, required } : null,
    count: required ? `${done} of ${required}` : "",
    doneNote: doneStatus ? doneNote(required - done, count(counts.later_open)) : "",
    hint: hintWords(finished, required, done),
    review: reviewWords(count(counts.reviews_open)),
    asks: asksWords(asks),
  };
}

export const parentIdOf = (task) => task?.links?.parent_task_id || null;

export const byTaskNumber = (left, right) => (left.number ?? 0) - (right.number ?? 0);

/** A parent's direct children, by number. */
export const childrenOf = (tasks, parentId) =>
  (tasks || []).filter((task) => parentIdOf(task) === parentId)
    .sort(byTaskNumber);
