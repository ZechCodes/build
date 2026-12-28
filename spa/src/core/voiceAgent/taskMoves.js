// Sends a status change that voice worked out, task by task, and says how each
// one ended. A task is sent only when it may be sent now, whatever was found or
// approved before, and only once for what the user asked.

import { refusedByBridge } from "../bridgeApi/v1/index.js";
import { moveCachedTask } from "../taskStatusMove.js";
import { taskStatus, taskStatusChoices } from "../trackerModel.js";
import { voiceRpc } from "./dataReads.js";
import { displayText } from "./displayText.js";
import { ALREADY_THERE, CHANGED, FAILED, UNKNOWN } from "./statusChangeResult.js";
import { taskTitle } from "./voiceRows.js";
import { readWholeList } from "./wholeTaskList.js";

/** Changes sent at the same time to one device. */
const AT_ONCE = 4;
/** How long the list still says which tasks may be sent. */
const FRESH_MS = 2_000;
const REASON_BYTES = 160;
const TASK_BYTES = 120;

export const LEFT_TO_REVIEW = "Only the review controls in Build can finish a pull request.";
const NO_LONGER_FITS = "It changed after Build found it, so it was left as it is.";
const GONE = "It is no longer in that project.";
const NOT_REACHED = "Voice stopped before this one, so it was left as it is.";
const NOT_READ = "Build could not read the tasks from their device again, so it was left as it is.";

export const mayMove = (task, columns, to) => taskStatusChoices(task, columns).some(({ id }) => id === to.id);
export const statusName = (id, columns) => columns.find((column) => column.id === id)?.name ?? id;
export const namedTask = ({ task }) => displayText(taskTitle(task), TASK_BYTES);

/** Whether a task still reads as the user saw it in the dialog. */
export const asShown = (shown, now) => taskTitle(now) === taskTitle(shown) && taskStatus(now) === taskStatus(shown);

const left = (reason) => ({ outcome: FAILED, reason });

/** How a task ends that may not be sent as it is `now`, or nothing when it may.
 * It still has to be what the user said and, once they `approved` it, also what
 * they saw. */
function notSent(now, { task }, { to, still, columns, approved }) {
  if (!now) return left(GONE);
  if (taskStatus(now) === to.id) return { outcome: ALREADY_THERE };
  if (!still(now) || (approved && !asShown(task, now))) return left(NO_LONGER_FITS);
  return mayMove(now, columns, to) ? null : left(LEFT_TO_REVIEW);
}

/** Counts what was sent, so that a failure after that is never called a failure
 * unless the bridge itself said no. */
function trackedSend({ lifetime, commit }) {
  const send = (effect) => commit(() => {
    const result = effect();
    send.count += 1;
    lifetime.sent();
    return result;
  });
  send.count = 0;
  return send;
}

function whyNotMoved(error, { sent, reopenedTo, to, columns, lifetime }) {
  const refusal = refusedByBridge(error);
  const answered = reopenedTo === undefined ? 0 : 1;
  if (sent > answered && !refusal) return { outcome: UNKNOWN };
  if (answered) {
    const reopened = `It was reopened and is now in ${statusName(reopenedTo, columns)}, but was not moved to ${to.name}.`;
    return { ...left(displayText([reopened, refusal && error.message].filter(Boolean).join(" "), REASON_BYTES)), reopened: true };
  }
  return left(!sent && !lifetime.current() ? NOT_REACHED : displayText(error.message, REASON_BYTES));
}

function movedTo(answer, { to, columns }) {
  if (!answer?.task) return { outcome: UNKNOWN };
  const now = taskStatus(answer.task);
  return now === to.id ? { outcome: CHANGED } : left(`Build left it in ${statusName(now, columns)}.`);
}

/** Sends one task, as the device's `list` and the saved one, which may have
 * heard of a change since, both have it. Without a list it is not sent. */
async function moveOne(entry, list, change, call) {
  if (!list) return left(call.lifetime.current() ? NOT_READ : NOT_REACHED);
  const early = notSent(list.tasks.find(({ id }) => id === entry.task.id), entry, change);
  if (early) return early;
  const target = { deviceId: entry.project.deviceId, projectId: entry.project.id, taskId: entry.task.id };
  const send = trackedSend(call);
  let reopenedTo;
  try {
    // The answer may come after the call ended, and still says what became of it.
    return movedTo(await moveCachedTask(target, change.to.id, voiceRpc(target, call.account, send), {
      check: (now) => {
        const ended = notSent(now, entry, change);
        if (ended) throw Object.assign(new Error(ended.reason), { ended });
      },
      onReopened: (status) => { reopenedTo = status; },
    }), change);
  } catch (error) {
    return error.ended ?? whyNotMoved(error, { ...change, sent: send.count, reopenedTo, lifetime: call.lifetime });
  }
}

/** One task and the status it is to have, which a request sends only once. */
const pieceOf = ({ project, task }, to) => [project.deviceId, project.id, task.id, to.id];

const statusOf = ({ outcome, reopened }) => {
  if (outcome === UNKNOWN) return "unknown";
  return outcome === CHANGED || reopened ? "status_changed" : null;
};

/** How this request's earlier try of a task ended, or nothing. */
export const earlierMove = (entry, to, { request }) => request.earlier(pieceOf(entry, to));

const isFresh = (list) => performance.now() - list.at <= FRESH_MS;

/** Gives the device's list, read again whenever the last one is no longer
 * fresh, or null from the first time that it can't be read. */
function latestList(target, lifetime, found) {
  let list = found;
  return async () => {
    if (list !== null && !(list && isFresh(list))) list = await readWholeList(target, lifetime);
    return list;
  };
}

/** Moves each task to `change.to`, a few at a time, and says how each ended.
 * `list` is the device's list when it was just read. All of them are taken at
 * once, so that a call made again meanwhile waits for them and sends none. */
export async function moveAll(moving, { list, ...change }, call) {
  const latest = latestList(change.target, call.lifetime, list);
  const moves = [];
  let before = Promise.resolve();
  for (let offset = 0; offset < moving.length; offset += AT_ONCE) {
    const ready = before.then(latest);
    const group = moving.slice(offset, offset + AT_ONCE).map((entry) => call.lifetime.request
      .once(pieceOf(entry, change.to), { ready, run: (now) => moveOne(entry, now, change, call), statusOf }));
    moves.push(...group);
    before = Promise.all(group);
  }
  const ended = await Promise.all(moves);
  return moving.map((entry, index) => ({ task: namedTask(entry), ...ended[index] }));
}
