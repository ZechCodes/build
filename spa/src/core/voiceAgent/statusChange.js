// Voice changes the status of one task, or of every task that fits what the user
// said. The model names a description, never a list: the app works out which
// tasks fit it, and changes those and no others.

import { captureDeviceGreeting, knownDeviceContext } from "../deviceContexts.js";
import { columnsOf, isFinished, taskStatus } from "../trackerModel.js";
import { SHORT_BYTES, onItsOwn } from "./listAnswers.js";
import { refused } from "./refusals.js";
import { repeated } from "./requestLimits.js";
import { pointedKinds, sameWords } from "./resolve.js";
import { ALREADY_THERE, FAILED, statusAnswer, taskCount } from "./statusChangeResult.js";
import { agentNamed, isNoOneAgent, isOneOf } from "./taskHolder.js";
import { LEFT_TO_REVIEW, asShown, earlierMove, mayMove, moveAll, namedTask, statusName } from "./taskMoves.js";
import { assigneeOf, taskTitle } from "./voiceRows.js";
import { readWholeList } from "./wholeTaskList.js";

const UNFINISHED = ["unfinished", "not finished", "open"];

const asPlan = (refusal) => ({ refusal });

/* ---- which tasks ---- */

/** Each part the user could have named has to be there, because a part left out
 * would change more tasks than they meant. */
function missingParts({ agent, status, project }) {
  const oneAgent = agent && !isNoOneAgent(agent);
  return [!status && 'status (the status they have now, or "unfinished")', !agent && 'agent (who has them, "nobody" or "anyone")',
    !project && !oneAgent && "project"].filter(Boolean);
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

/** The project's own tasks and columns, as its device has them now. The cached
 * list may lack some, so it never says which tasks to change. */
async function heldTasks({ target }, directory, lifetime) {
  const row = directory.sources.projects.find(sameProject(target));
  if (!row) return asPlan(refused("task_list_not_read", "that project"));
  if (!deviceIsConnected(target.deviceId)) return asPlan(refused("status_device_away", row.device || "That device"));
  const list = await readWholeList(target, lifetime);
  if (!list) return asPlan(refused("task_list_not_read", row.name));
  const project = { deviceId: target.deviceId, id: target.projectId };
  return { held: { list, project: row, columns: columnsOf(list.columns), entries: list.tasks.map((task) => ({ project, task })) } };
}

function projectNamed(value, directory) {
  if (!value) return {};
  const found = directory.resolve(value, ["projects"], { orOpen: true, live: true });
  return found.row ? { project: found.row } : asPlan(directory.refuse(found));
}

/** The task that `find` finds, as the list just read has it. */
function foundOnList(find, held, directory) {
  const found = find(directory);
  if (!found.row) return asPlan(directory.refuse(found));
  const entry = held.entries.find(({ task }) => task.id === found.row.target.taskId);
  if (!entry) return asPlan(refused("task_not_there", { task: found.row.name, project: held.project.name }));
  return { entry, target: found.row.qualified };
}

/** The one task named, and only if everything else said of it is true. It is
 * looked up again once the whole list was read, which may hold others of that
 * name. */
async function oneTask(args, directory, lifetime) {
  const { project, refusal } = projectNamed(args.project, directory);
  if (refusal) return { refusal };
  // Only "this task" is the one on screen. "It" may be something they spoke of.
  const orOpen = pointedKinds(args.task, ["tasks"]).length > 0;
  if (orOpen && directory.openTasks) {
    return asPlan({ ...refused("open_task_changed"), choices: directory.openTasks.map(directory.describe) });
  }
  const find = (among) => among.resolve(args.task, ["tasks"], { orOpen, within: project ? sameProject(project.target) : undefined });
  const saved = find(directory);
  if (!saved.row && !project) return asPlan(directory.refuse(saved));
  const { held, refusal: notHeld } = await heldTasks(project ?? saved.row, directory, lifetime);
  if (notHeld) return asPlan(notHeld);
  const { entry, target, refusal: notThere } = foundOnList(find, held, await directory.again());
  if (notThere) return asPlan(notThere);
  const { still, refusal: isNot } = saidOfTask(args, entry, held, directory);
  return isNot ? asPlan(isNot) : { held, fitting: [entry], still, target };
}

/** `{ still }`, which is true while the task is what the user said it was, or a
 * refusal when it isn't. */
function saidOfTask({ agent: who, status: now }, entry, held, directory) {
  const { agent, refusal: noAgent } = who ? agentNamed(who, directory) : {};
  const { status, refusal: noStatus } = now ? statusNamed(now, held.columns) : {};
  if (noAgent || noStatus) return asPlan(noAgent ?? noStatus);
  const still = (task) => (!agent || agent.has(assigneeOf({ ...entry, task }))) && (!status || status.has(task));
  return still(entry.task) ? { still } : asPlan(refused("task_is_not_that", taskTitle(entry.task)));
}

/** Every task that fits the description, in one project. */
async function describedTasks(args, directory, lifetime) {
  const missing = missingParts(args);
  if (missing.length) return asPlan(refused("tasks_not_described", missing.join("; ")));
  const { project, refusal: noProject } = projectNamed(args.project, directory);
  if (noProject) return asPlan(noProject);
  const { agent, refusal: noAgent } = agentNamed(args.agent, directory, project && { within: sameProject(project.target) });
  if (noAgent) return asPlan(noAgent);
  const { held, refusal: notHeld } = await heldTasks(project ?? agent.row, directory, lifetime);
  if (notHeld) return asPlan(notHeld);
  const { status, refusal: noStatus } = statusNamed(args.status, held.columns);
  if (noStatus) return asPlan(noStatus);
  const description = `${status.words} tasks${agent.words}`;
  const fits = (task) => agent.has(assigneeOf({ project: held.entries[0]?.project, task })) && status.has(task);
  return { held, fitting: held.entries.filter(({ task }) => fits(task)), still: fits, whose: agent, description,
    target: [description, held.project.qualified].join(" · ") };
}

/** Says what was looked for, and how many of theirs already are where the user
 * wants them, as after a call that is made again. */
function nothingFits({ held, whose, description }, to) {
  const there = held.entries.filter((entry) => whose.has(assigneeOf(entry)) && taskStatus(entry.task) === to.id).length;
  return refused("no_task_fits", { description: `${description} in ${held.project.name}`, there, to: to.name });
}

/* ---- the change ---- */

const alsoSaid = ({ there, tried, review }, to) => [there.length && `${taskCount(there.length)} already in ${to.name}.`,
  tried.length && `${taskCount(tried.length)} already tried for this request.`,
  review.length && `${taskCount(review.length)} left out. ${LEFT_TO_REVIEW}`].filter(Boolean).join("\n");

/** The tasks that are to change, and those that are there already, that this
 * request tried before, or that only a review can move. */
function sorted(fitting, to, columns, lifetime) {
  const isThere = ({ task }) => taskStatus(task) === to.id;
  const groups = Object.groupBy(fitting, (entry) => {
    if (isThere(entry)) return "there";
    if (earlierMove(entry, to, lifetime)) return "tried";
    return mayMove(entry.task, columns, to) ? "moving" : "review";
  });
  return { there: [], tried: [], moving: [], review: [], ...groups };
}

/** Whether each task the user is about to approve is still as the dialog says. */
async function stillAsShown(moving, still, directory) {
  const now = await directory.currentTasks(moving[0].project);
  return moving.every(({ task }) => {
    const latest = now.find(({ id }) => id === task.id);
    return latest && still(latest) && asShown(task, latest);
  });
}

async function changePlan({ held, fitting, still, target }, to, directory, lifetime, account) {
  const { project, columns } = held;
  const groups = sorted(fitting, to, columns, lifetime);
  const { there, tried, moving, review } = groups;
  const known = [...there.map((entry) => ({ task: namedTask(entry), outcome: ALREADY_THERE })),
    ...review.map((entry) => ({ task: namedTask(entry), outcome: FAILED, reason: LEFT_TO_REVIEW })),
    ...await Promise.all(tried.map(async (entry) => ({ task: namedTask(entry), ...await earlierMove(entry, to, lifetime) })))];
  const answer = (outcomes) => statusAnswer([...outcomes, ...known], { to: to.name, project: project.name });
  if (!moving.length) {
    const ended = answer([])(SHORT_BYTES);
    return tried.length && !ended.error ? repeated(ended) : ended;
  }
  const change = { to, still, columns, target: project.target };
  const executeWith = (how) => async (commit, fit = onItsOwn) =>
    fit(answer(await moveAll(moving, { ...change, ...how }, { lifetime, account, commit })));
  return {
    title: `Change ${taskCount(moving.length)} to ${to.name}`, target,
    confirmLabel: `Change ${taskCount(moving.length)}`,
    statusChanges: moving.map(({ task }) => ({ title: taskTitle(task), from: statusName(taskStatus(task), columns) })),
    detail: alsoSaid(groups, to),
    change: [to.id, project.key, ...moving.map(({ task }) => task.id).toSorted()], inPieces: true,
    revalidate: () => stillAsShown(moving, still, directory),
    execute: executeWith({ list: held.list }),
    // The user may have taken a while to approve it, so the list is read again.
    executeApproved: executeWith({ approved: true }),
  };
}

export async function statusChangePlan(args, directory, lifetime, account) {
  const tasks = await (args.task ? oneTask : describedTasks)(args, directory, lifetime);
  if (tasks.refusal) return tasks.refusal;
  const to = columnNamed(args.to, tasks.held.columns);
  if (!to) return unknownStatus("to", tasks.held.columns).refusal;
  return tasks.fitting.length ? changePlan(tasks, to, directory, lifetime, account) : nothingFits(tasks, to);
}
