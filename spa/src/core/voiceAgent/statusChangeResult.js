// What became of a status change, told task by task: to the model as an answer,
// and to the user as a notice.

import { notifyError, notifySuccess } from "../notify.js";
import { mostThatFit } from "./listAnswers.js";
import { LATE_CHANGE } from "./lateChange.js";
import { refused } from "./refusals.js";

export const CHANGED = "changed";
export const ALREADY_THERE = "already_there";
export const FAILED = "failed";
export const UNKNOWN = "unknown";

/** What the user has to hear about comes first, as a long list may be cut. */
const TOLD_FIRST = [FAILED, UNKNOWN, CHANGED, ALREADY_THERE];
const NOTICE_TASKS = 5;

export const taskCount = (count) => `${count} ${count === 1 ? "task" : "tasks"}`;

const countOf = (tasks, outcome) => tasks.filter((task) => task.outcome === outcome).length;

const summaryOf = (tasks) => Object.fromEntries([CHANGED, ALREADY_THERE, FAILED, UNKNOWN]
  .map((outcome) => [outcome, countOf(tasks, outcome)]));

/** A task that was reopened but got no further did change. */
const isChange = ({ outcome, reopened }) => outcome === CHANGED || Boolean(reopened);

function overall(counts, tasks) {
  if (tasks.some(isChange)) return "status_changed";
  return counts.unknown ? LATE_CHANGE.status : ALREADY_THERE;
}

/** The reasons there were. One in the device's own words may name a task, and
 * then `general` is there to be said instead. */
const reasonsOf = (tasks, mayName) => [...new Set(tasks.map(({ reason, general }) => (mayName ? reason : general ?? reason)).filter(Boolean))]
  .slice(0, 2).join(" ");

const NAMES_LEFT_OUT = "Which tasks is left out, because voice may not look things up without asking just now.";

/** The answer for a finished change, as long as its room allows: how many ended
 * which way and, where voice `mayName` them, which. `tasks` are
 * `{ task, outcome, reason, general }`. */
export function statusAnswer(tasks, { to, project, mayName }) {
  const counts = summaryOf(tasks);
  const reasons = reasonsOf(tasks, mayName);
  if (counts.failed && !counts.unknown && !tasks.some(isChange)) {
    return () => ({ ...refused("status_not_changed", reasons), ...counts });
  }
  const told = tasks.map(({ task, outcome, reason }) => ({ task, outcome, ...(reason && { reason }) }))
    .toSorted((left, right) => TOLD_FIRST.indexOf(left.outcome) - TOLD_FIRST.indexOf(right.outcome));
  const status = overall(counts, tasks);
  const ended = { status, ...(status === LATE_CHANGE.status && { hint: LATE_CHANGE.hint }), to, project, ...counts };
  if (!mayName) return () => ({ ...ended, ...(reasons && { reason: reasons }), note: NAMES_LEFT_OUT });
  return (limit) => mostThatFit(told, (shown) => ({ ...ended, tasks: shown,
    ...(shown.length < told.length && { note: `${told.length - shown.length} more not shown.` }) }), limit);
}

const line = ({ task, outcome, reason }) =>
  `${task}: ${outcome === UNKNOWN ? "outcome unknown, check before asking again." : reason}`;

/** Says how a change ended, with every task's name, as it is only shown. Only the
 * user can check what Build could not. */
export function notifyStatusChange(target, { to, changed, failed, unknown }, tasks) {
  const missed = failed + unknown;
  if (!missed) return notifySuccess(`Changed ${taskCount(changed)} to ${to} · ${target}`);
  const shown = tasks.filter(({ outcome }) => outcome === FAILED || outcome === UNKNOWN).slice(0, NOTICE_TASKS);
  const more = missed > shown.length ? [`${missed - shown.length} more.`] : [];
  return notifyError(`Changed ${changed} of ${taskCount(changed + missed)} to ${to} · ${target}`, [...shown.map(line), ...more].join("\n"));
}
