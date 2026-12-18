// What a parent's card says about its children (Sub-tasks Plan 3.2–3.6,
// #1224), read off the row's `subtasks` counts, and which tasks the board
// shows by default: top-level asks, with sub-tasks behind their parent.
//
// Pure: no DOM, no app imports.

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
 * The card's progress, or null for a task with no children. Every field is
 * the words or numbers the card draws, empty when it draws nothing:
 *
 *   bar/count  required children Done out of required, when there are any
 *   doneNote   the parent is Done with children still open
 *   hint       every required child is Done and the parent is not yet (3.3.2)
 *   review     the review children still open
 *   asks       children waiting on the user's answer (3.6.3)
 *   counted    the counts name at least one child, so an empty cached list
 *              is one not read yet rather than a parent with none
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
    counted: [required, counts.later_open, counts.reviews_open, asks].some((n) => count(n) > 0),
  };
}

export const parentIdOf = (task) => task?.links?.parent_task_id || null;

/** One direct ask: no parent, and not set aside for later. */
export const isTopLevel = (task) => !parentIdOf(task) && task?.later !== true;

/** What the Board and List draw (3.4.1, 3.4.6): top-level tasks only, once
 *  the cached greeting says the bridge lists sub-tasks and unless the reader
 *  asked to see them. An old bridge keeps today's flat board. */
export const topLevelOnly = (tasks, support, showSubtasks) =>
  support?.listSubtasks === true && !showSubtasks ? tasks.filter(isTopLevel) : tasks;

/** A parent's direct children, by number. */
export const childrenOf = (tasks, parentId) =>
  (tasks || []).filter((task) => parentIdOf(task) === parentId)
    .sort((left, right) => (left.number ?? 0) - (right.number ?? 0));
