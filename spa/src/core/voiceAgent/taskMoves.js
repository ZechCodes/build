// Sends a status change that voice worked out, task by task, and says how each
// one ended. A task is sent only when it may be sent now, whatever was found or
// approved before, and only once for what the user asked.

import { refusedByBridge } from "../bridgeApi/v1/index.js";
import { bridgeCapabilities } from "../changeEvents.js";
import { moveCachedTask } from "../taskStatusMove.js";
import { isFinished, taskStatus, taskStatusChoices } from "../trackerModel.js";
import { voiceRpc, withinTime } from "./dataReads.js";
import { displayText } from "./displayText.js";
import { ALREADY_THERE, CHANGED, FAILED, UNKNOWN } from "./statusChangeResult.js";
import { taskTitle } from "./voiceRows.js";

/** Changes sent at the same time to one device. */
const AT_ONCE = 4;
/** How long what a device said of a task still says whether it may be sent, from
 * when that began to be read. A task's own read may take as long. */
const FRESH_MS = 2_000;
export const REASON_BYTES = 160;
const TASK_BYTES = 120;

export const LEFT_TO_REVIEW = "Only the review controls in Build can finish a pull request.";
export const NO_LONGER_FITS = "It changed after Build found it, so it was left as it is.";
export const GONE = "It is no longer in that project.";
const NOT_DONE = "Build could not change it.";
export const NOT_REACHED = "Voice stopped before this one, so it was left as it is.";
export const NOT_READ = "Build could not read it from its device again in time, so it was left as it is.";

export const mayMove = (task, columns, to) => taskStatusChoices(task, columns).some(({ id }) => id === to.id);
export const statusName = (id, columns) => columns.find((column) => column.id === id)?.name ?? id;
export const namedTask = ({ task }) => displayText(taskTitle(task), TASK_BYTES);

/** Whether a task still reads as the user saw it in the dialog. */
export const asShown = (shown, now) => taskTitle(now) === taskTitle(shown) && taskStatus(now) === taskStatus(shown);

/** `general` says the same as a `reason` that may name the task. */
const left = (reason, general) => ({ outcome: FAILED, reason, ...(general && { general }) });

/** Stops a task before anything more of it is sent. */
const stopWith = (ended) => { throw Object.assign(new Error(ended.reason), { ended }); };

/** How a task ends that may not be sent as it is `now`, or nothing when it may.
 * It still has to be what the user said and, once they `approved` it, also what
 * they saw. */
function notSent(now, { task }, { to, still, columns, approved }) {
  if (!now) return left(GONE);
  if (taskStatus(now) === to.id) return { outcome: ALREADY_THERE };
  if (!still(now) || (approved && !asShown(task, now))) return left(NO_LONGER_FITS);
  return mayMove(now, columns, to) ? null : left(LEFT_TO_REVIEW);
}

/* ---- what the device has now ---- */

const isFresh = ({ at }) => performance.now() - at <= FRESH_MS;

/** The one task, as its device has it now. A bridge that can't look one up by
 * number gives the task with its timeline. */
async function askForTask({ deviceId, projectId, taskId }, number, lifetime) {
  const rpc = voiceRpc({ deviceId }, lifetime, (effect) => effect());
  const { detailV2, lookup } = bridgeCapabilities(deviceId).tasks;
  const looksUp = lookup && !detailV2;
  const { task } = await (looksUp ? rpc("tasks.lookup", { project_id: projectId, number }) : rpc("tasks.get", { task_id: taskId }, { taskRecordOnly: true }));
  return task?.id === taskId && task.project_id === projectId ? task : null;
}

/** `{ task, at }`, whose task is null when it is gone, or nothing at all when it
 * could not be read in time. */
export function readTaskNow(target, number, lifetime) {
  const at = performance.now();
  return withinTime(lifetime, FRESH_MS, async (bounded) => ({ task: await askForTask(target, number, bounded), at })).catch(() => null);
}

/* ---- sending one task ---- */

/** Counts what was sent, so that a failure after that is never called a failure
 * unless the bridge itself said no. The first is sent only while what the device
 * said is fresh. */
export function trackedSend({ lifetime, commit }, known) {
  const send = (effect) => commit(() => {
    if (!send.count && !isFresh(known)) stopWith(left(NOT_READ));
    const result = effect();
    send.count += 1;
    lifetime.sent();
    return result;
  });
  send.count = 0;
  return send;
}

/** In the device's own words, which may name the task. */
const inItsWords = (message, before = "") => left(displayText([before, message].filter(Boolean).join(" "), REASON_BYTES), before || NOT_DONE);

const onlyReopened = (now, { to, columns }) => `It was reopened and is now in ${statusName(now, columns)}, but was not moved to ${to.name}.`;

function whyNotMoved(error, { sent, reopenedTo, lifetime, ...change }) {
  const refusal = refusedByBridge(error);
  const reopened = reopenedTo !== undefined;
  if (sent > (reopened ? 1 : 0) && !refusal) return notKnown(reopened, change);
  if (reopened) return { ...inItsWords(refusal && error.message, onlyReopened(reopenedTo, change)), reopened };
  return !sent && !lifetime.current() ? left(NOT_REACHED) : inItsWords(error.message);
}

const notKnown = (reopened, { to }) =>
  ({ outcome: UNKNOWN, ...(reopened && { reason: `It was reopened. Whether it is now in ${to.name} is not known.` }) });

/** What the device's answer to the last call says became of the task. */
function movedTo(answer, reopened, change) {
  if (!answer?.task) return notKnown(reopened, change);
  const now = taskStatus(answer.task);
  if (now === change.to.id) return { outcome: CHANGED };
  return reopened ? { ...left(onlyReopened(now, change)), reopened } : left(`Build left it in ${statusName(now, change.columns)}.`);
}

/** Goes on after a reopening only when the device's answer says that it was. An
 * older bridge keeps the old status of a closed task, so `state` has to be there. */
function assertReopened(task, { columns }) {
  const isWhole = [task?.status, task?.state].every((part) => typeof part === "string");
  if (!isWhole) stopWith({ outcome: UNKNOWN });
  if (isFinished(task)) stopWith(left(`Build left it in ${statusName(taskStatus(task), columns)}.`));
}

/** Sends one task, as the device, by what is `known` from it, and the saved
 * list, which may have heard of a change since, both have it. */
async function sendKnown(known, target, entry, change, call) {
  if (!known) return left(call.lifetime.current() ? NOT_READ : NOT_REACHED);
  const early = notSent(known.task, entry, change);
  if (early) return early;
  const send = trackedSend(call, known);
  let reopenedTo;
  try {
    // The answer may come after the call ended, and still says what became of it.
    const answer = await moveCachedTask(target, change.to.id, voiceRpc(target, call.account, send), {
      check: (now) => {
        const ended = notSent(now, entry, change);
        if (ended) stopWith(ended);
      },
      onReopened: (status, task) => {
        assertReopened(task, change);
        reopenedTo = status;
      },
    });
    return movedTo(answer, reopenedTo !== undefined, change);
  } catch (error) {
    return error.ended ?? whyNotMoved(error, { ...change, sent: send.count, reopenedTo, lifetime: call.lifetime });
  }
}

/** Sends one task by the `list` it was found on while that is fresh, and
 * otherwise by a read of its own. Without a list it is always read. */
async function moveOne(entry, list, change, call) {
  const target = { deviceId: entry.project.deviceId, projectId: entry.project.id, taskId: entry.task.id };
  if (list && isFresh(list)) {
    const ended = await sendKnown({ task: entry.task, at: list.at }, target, entry, change, call);
    if (ended.reason !== NOT_READ) return ended;
  }
  return sendKnown(await readTaskNow(target, entry.task.number, call.lifetime), target, entry, change, call);
}

/** One task and the status it is to have, which a request sends only once. */
const pieceOf = ({ project, task }, to) => [project.deviceId, project.id, task.id, to.id];

const statusOf = ({ outcome, reopened }) => {
  if (outcome === UNKNOWN) return "unknown";
  return outcome === CHANGED || reopened ? "status_changed" : null;
};

/** How this request's earlier try of a task ended, or nothing. */
export const earlierMove = (entry, to, lifetime) => lifetime.request.earlier(pieceOf(entry, to), lifetime);

/** Moves each task to `change.to`, a few at a time, and says how each ended.
 * `list` is the device's list they were found on, when it was just read. All of
 * them are taken at once, so that a call made again meanwhile waits for them and
 * sends none. */
export async function moveAll(moving, { list, ...change }, call) {
  const moves = [];
  let before = Promise.resolve();
  for (let offset = 0; offset < moving.length; offset += AT_ONCE) {
    const ready = before;
    const group = moving.slice(offset, offset + AT_ONCE).map((entry) => call.lifetime.request
      .once(pieceOf(entry, change.to), { ready, run: () => moveOne(entry, list, change, call), statusOf }, call.lifetime));
    moves.push(...group);
    before = Promise.all(group);
  }
  const ended = await Promise.all(moves);
  return moving.map((entry, index) => ({ task: namedTask(entry), ...ended[index] }));
}
