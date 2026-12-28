// What became of a status change, told task by task: to the model as an answer,
// and to the user as a notice.

import { notifyError, notifySuccess } from "../notify.js";
import { namedAnswer } from "./delivery.js";
import { ANSWER_BYTES, bytesAsRead, mostThatFit } from "./listAnswers.js";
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

const joinedOnce = (reasons) => [...new Set(reasons.filter(Boolean))].slice(0, 2).join(" ");
const reasonsOf = (tasks) => joinedOnce(tasks.map(({ reason }) => reason));
/** A reason in the device's own words may name a task, and then `general` is
 * there to be said instead. */
const generalReasonsOf = (tasks) => joinedOnce(tasks.map(({ reason, general }) => general ?? reason));

const NAMES_LEFT_OUT = "Which tasks is left out, because voice may not look things up without asking just now.";

/** How many ended which way, with as much of why as fits, and no names. */
function countsOnly(ended, tasks, limit) {
  const reason = generalReasonsOf(tasks);
  const note = { note: NAMES_LEFT_OUT };
  const answers = [...(reason ? [{ ...ended, reason, ...note }] : []), { ...ended, ...note }];
  return answers.find((answer) => bytesAsRead(answer) <= limit) ?? ended;
}

/** The answer for a finished change, as long as its room allows: how many ended
 * which way, and which. `tasks` are `{ task, outcome, reason, general }`, and
 * `project` is the row of the one they are in. */
export function statusAnswer(tasks, { to, project }) {
  const from = [project.target.deviceId];
  const counts = summaryOf(tasks);
  if (counts.failed && !counts.unknown && !tasks.some(isChange)) {
    const notChanged = (reasons) => ({ ...refused("status_not_changed", reasons), ...counts });
    return () => namedAnswer(notChanged(reasonsOf(tasks)), () => notChanged(generalReasonsOf(tasks)), from);
  }
  const told = tasks.map(({ task, outcome, reason }) => ({ task, outcome, ...(reason && { reason }) }))
    .toSorted((left, right) => TOLD_FIRST.indexOf(left.outcome) - TOLD_FIRST.indexOf(right.outcome));
  const status = overall(counts, tasks);
  const ended = { status, ...(status === LATE_CHANGE.status && { hint: LATE_CHANGE.hint }), to, project: project.name, ...counts };
  const naming = (shown) => ({ ...ended, tasks: shown,
    ...(shown.length < told.length && { note: `${told.length - shown.length} more not shown.` }) });
  return (limit = ANSWER_BYTES) => namedAnswer(mostThatFit(told, naming, limit), () => countsOnly(ended, tasks, limit), from);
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
