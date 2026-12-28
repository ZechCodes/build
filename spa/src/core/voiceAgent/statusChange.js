// Voice changes the status of one task, or of every task that fits what the user
// said. The model names a description, never a list: the app works out which
// tasks fit it, and changes those and no others.

import { refusedByBridge } from "../bridgeApi/v1/index.js";
import { captureDeviceGreeting, knownDeviceContext } from "../deviceContexts.js";
import { moveCachedTask } from "../taskStatusMove.js";
import { columnsOf, isFinished, taskStatus, taskStatusChoices } from "../trackerModel.js";
import { voiceRpc } from "./dataReads.js";
import { displayText } from "./displayText.js";
import { onItsOwn } from "./listAnswers.js";
import { refused } from "./refusals.js";
import { pointedKinds, sameWords } from "./resolve.js";
import { ALREADY_THERE, CHANGED, FAILED, UNKNOWN, statusAnswer, taskCount } from "./statusChangeResult.js";
import { assigneeOf, taskTitle, workersOf } from "./voiceRows.js";

const NOBODY = ["nobody", "no one", "none", "unassigned"];
const ANYONE = ["anyone", "anybody", "everyone", "everybody", "any", "all"];
const UNFINISHED = ["unfinished", "not finished", "open"];
const isOneOf = (words, value) => words.some((word) => sameWords(word, value));

/** Changes sent at the same time to one device. */
const AT_ONCE = 4;
const REASON_BYTES = 160;
const TASK_BYTES = 120;

const LEFT_TO_REVIEW = "Only the review controls in Build can finish a pull request.";
const NO_LONGER_FITS = "It changed after Build found it, so it was left as it is.";
const NOT_REACHED = "Voice stopped before this one, so it was left as it is.";

const asPlan = (refusal) => ({ refusal });

/* ---- which tasks ---- */

/** Each part the user could have named has to be there, because a part left out
 * would change more tasks than they meant. */
function missingParts({ agent, status, project }) {
  const oneAgent = agent && !isOneOf([...NOBODY, ...ANYONE], agent);
  return [!status && 'status (the status they have now, or "unfinished")', !agent && 'agent (who has them, "nobody" or "anyone")',
    !project && !oneAgent && "project"].filter(Boolean);
}

/** `{ agent }`, whose `has(entry)` is true for the tasks it means. */
function agentNamed(value, directory, options) {
  if (isOneOf(NOBODY, value)) return { agent: { words: " that nobody has", has: (entry) => !entry.task.assignee } };
  if (isOneOf(ANYONE, value)) return { agent: { words: "", has: () => true } };
  const found = directory.addressee(value, options);
  if (!found.row) return asPlan(directory.refuse(found));
  const { row } = found;
  const workers = new Set(workersOf(row));
  return { agent: { row, words: ` of ${row.name}`, has: (entry) => workers.has(assigneeOf(entry)) } };
}

const columnNamed = (value, columns) => columns.find(({ id, name }) => sameWords(name, value) || sameWords(id, value));

const unknownStatus = (argument, columns) => asPlan({ error: "unknown_status",
  hint: `Nothing was changed. "${argument}" is not a status of that project. Use one of these.`, choices: columns.map(({ name }) => name) });

/** `{ status }`, whose `has(task)` is true for the tasks that have it now. */
function statusNamed(value, columns) {
  const column = columnNamed(value, columns);
  if (column) return { status: { words: column.name, has: (task) => taskStatus(task) === column.id } };
  if (isOneOf(UNFINISHED, value)) return { status: { words: "unfinished", has: (task) => !isFinished(task) } };
  return unknownStatus("status", columns);
}

const sameProject = (target) => (row) => row.target.deviceId === target.deviceId && row.target.projectId === target.projectId;

const deviceIsConnected = (deviceId) => Boolean(captureDeviceGreeting(knownDeviceContext(deviceId)));

/** The project's own tasks and columns, as the app holds them. */
function heldTasks({ target }, directory) {
  const row = directory.sources.projects.find(sameProject(target));
  const list = directory.taskLists.find(({ project }) => project.deviceId === target.deviceId && project.id === target.projectId);
  if (!row || !list?.cached) return asPlan(refused("task_list_not_loaded", row?.name ?? "that project"));
  if (!deviceIsConnected(target.deviceId)) return asPlan(refused("status_device_away", row.device || "That device"));
  return { held: { project: row, columns: columnsOf(list.columns), entries: list.tasks.map((task) => ({ project: list.project, task })) } };
}

function projectNamed(value, directory) {
  if (!value) return {};
  const found = directory.resolve(value, ["projects"], { orOpen: true, live: true });
  return found.row ? { project: found.row } : asPlan(directory.refuse(found));
}

/** The one task named, and only if everything else said of it is true. */
function oneTask(args, directory) {
  const { project, refusal } = projectNamed(args.project, directory);
  if (refusal) return { refusal };
  // Only "this task" is the one on screen. "It" may be something they spoke of.
  const orOpen = pointedKinds(args.task, ["tasks"]).length > 0;
  if (orOpen && directory.openTasks) {
    return asPlan({ ...refused("open_task_changed"), choices: directory.openTasks.map(directory.describe) });
  }
  const found = directory.resolve(args.task, ["tasks"], { orOpen, within: project ? sameProject(project.target) : undefined });
  if (!found.row) return asPlan(directory.refuse(found));
  const { held, refusal: away } = heldTasks(found.row, directory);
  if (away) return asPlan(away);
  const entry = held.entries.find(({ task }) => task.id === found.row.target.taskId);
  if (!entry) return asPlan(refused("task_list_not_loaded", held.project.name));
  return saidOfTask(args, entry, held, directory) ?? { held, fitting: [entry], still: () => true, target: found.row.qualified };
}

/** A refusal when the task is not what the user said it was. */
function saidOfTask({ agent: who, status: now }, entry, held, directory) {
  const { agent, refusal: noAgent } = who ? agentNamed(who, directory) : {};
  const { status, refusal: noStatus } = now ? statusNamed(now, held.columns) : {};
  if (noAgent || noStatus) return asPlan(noAgent ?? noStatus);
  const isSo = (!agent || agent.has(entry)) && (!status || status.has(entry.task));
  return isSo ? null : asPlan(refused("task_is_not_that", taskTitle(entry.task)));
}

/** Every task that fits the description, in one project. */
function describedTasks(args, directory) {
  const missing = missingParts(args);
  if (missing.length) return asPlan(refused("tasks_not_described", missing.join("; ")));
  const { project, refusal: noProject } = projectNamed(args.project, directory);
  if (noProject) return asPlan(noProject);
  const { agent, refusal: noAgent } = agentNamed(args.agent, directory, project && { within: sameProject(project.target) });
  if (noAgent) return asPlan(noAgent);
  const { held, refusal: notHeld } = heldTasks(project ?? agent.row, directory);
  if (notHeld) return asPlan(notHeld);
  const { status, refusal: noStatus } = statusNamed(args.status, held.columns);
  if (noStatus) return asPlan(noStatus);
  const description = `${status.words} tasks${agent.words}`;
  const fits = (task) => agent.has({ project: held.entries[0]?.project, task }) && status.has(task);
  return { held, fitting: held.entries.filter(({ task }) => fits(task)), still: fits, whose: agent, description,
    target: [description, held.project.qualified].join(" · ") };
}

/** Says what was looked for, and how many of theirs already are where the user
 * wants them, as after a call that is made again. */
function nothingFits({ held, whose, description }, to) {
  const there = held.entries.filter((entry) => whose.has(entry) && taskStatus(entry.task) === to.id).length;
  return refused("no_task_fits", { description: `${description} in ${held.project.name}`, there, to: to.name });
}

/* ---- the change ---- */

const mayMove = (task, columns, to) => taskStatusChoices(task, columns).some(({ id }) => id === to.id);

/** Tells whether each part of a change was sent, so that a failure after that
 * is never called a failure unless the bridge itself said no. */
function trackedSend(lifetime, commit) {
  const send = (effect) => commit(() => {
    const result = effect();
    send.count += 1;
    lifetime.sent();
    return result;
  });
  send.count = 0;
  return send;
}

function whyNotMoved(error, send, lifetime) {
  if (send.count > 1 || send.count === 1 && !refusedByBridge(error)) return { outcome: UNKNOWN };
  if (!send.count && !error.leftAlone && !lifetime.current()) return { outcome: FAILED, reason: NOT_REACHED };
  return { outcome: FAILED, reason: displayText(error.message, REASON_BYTES) };
}

const leaveAlone = (reason) => { throw Object.assign(new Error(reason), { leftAlone: true }); };

function movedTo(answer, { to, columns }) {
  if (!answer) return { outcome: ALREADY_THERE };
  if (!answer.task) return { outcome: UNKNOWN };
  const now = taskStatus(answer.task);
  return now === to.id ? { outcome: CHANGED } : { outcome: FAILED, reason: `Build left it in ${statusName(now, columns)}.` };
}

const statusName = (id, columns) => columns.find((column) => column.id === id)?.name ?? id;

async function moveOne({ project, task }, change, { lifetime, account, commit }) {
  const { to, still } = change;
  const target = { deviceId: project.deviceId, projectId: project.id, taskId: task.id };
  const send = trackedSend(lifetime, commit);
  try {
    // The answer may come after the call ended, and still says what became of it.
    return movedTo(await moveCachedTask(target, to.id, voiceRpc(target, account, send), (now, columns) => {
      if (taskStatus(now) === to.id) return;
      if (!still(now)) leaveAlone(NO_LONGER_FITS);
      if (!mayMove(now, columns, to)) leaveAlone(LEFT_TO_REVIEW);
    }), change);
  } catch (error) {
    return whyNotMoved(error, send, lifetime);
  }
}

const named = ({ task }) => displayText(taskTitle(task), TASK_BYTES);

async function moveAll(moving, change, call) {
  const outcomes = [];
  for (let offset = 0; offset < moving.length; offset += AT_ONCE) {
    outcomes.push(...await Promise.all(moving.slice(offset, offset + AT_ONCE)
      .map(async (entry) => ({ task: named(entry), ...await moveOne(entry, change, call) }))));
  }
  return outcomes;
}

const alsoSaid = (there, review, to) => [there && `${taskCount(there)} already in ${to.name}.`,
  review && `${taskCount(review)} left out. ${LEFT_TO_REVIEW}`].filter(Boolean).join("\n");

/** Whether each task the user is about to approve is still as the dialog says. */
async function stillAsShown(moving, still, directory) {
  const now = await directory.currentTasks(moving[0].project);
  return moving.every(({ task }) => {
    const latest = now.find(({ id }) => id === task.id);
    return latest && taskStatus(latest) === taskStatus(task) && still(latest);
  });
}

function changePlan({ held, fitting, still, target }, to, directory, lifetime, account) {
  const { project, columns } = held;
  const [there, others] = [true, false].map((yes) => fitting.filter(({ task }) => (taskStatus(task) === to.id) === yes));
  const [moving, review] = [true, false].map((yes) => others.filter(({ task }) => mayMove(task, columns, to) === yes));
  const known = [...there.map((entry) => ({ task: named(entry), outcome: ALREADY_THERE })),
    ...review.map((entry) => ({ task: named(entry), outcome: FAILED, reason: LEFT_TO_REVIEW }))];
  const answer = (outcomes) => statusAnswer([...outcomes, ...known], { to: to.name, project: project.name });
  if (!moving.length) return answer([])();
  const change = { to, still, columns };
  return {
    title: `Change ${taskCount(moving.length)} to ${to.name}`, target,
    confirmLabel: `Change ${taskCount(moving.length)}`,
    statusChanges: moving.map(({ task }) => ({ title: taskTitle(task), from: statusName(taskStatus(task), columns) })),
    detail: alsoSaid(there.length, review.length, to),
    change: [to.id, project.key, ...moving.map(({ task }) => task.id).toSorted()],
    revalidate: () => stillAsShown(moving, still, directory),
    execute: async (commit, fit = onItsOwn) => fit(answer(await moveAll(moving, change, { lifetime, account, commit }))),
  };
}

export function statusChangePlan(args, directory, lifetime, account) {
  const tasks = args.task ? oneTask(args, directory) : describedTasks(args, directory);
  if (tasks.refusal) return tasks.refusal;
  const to = columnNamed(args.to, tasks.held.columns);
  if (!to) return unknownStatus("to", tasks.held.columns).refusal;
  return tasks.fitting.length ? changePlan(tasks, to, directory, lifetime, account) : nothingFits(tasks, to);
}
