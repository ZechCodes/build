// Voice changes the status of one task, or of every task that fits what the user
// said. The model names a description, never a list: the app works out which
// tasks fit it, and changes those and no others.

import { isFinished, taskStatus } from "../trackerModel.js";
import { isNamed } from "./delivery.js";
import { SHORT_BYTES, onItsOwn } from "./listAnswers.js";
import { oneTask, projectNamed } from "./oneTask.js";
import { refused } from "./refusals.js";
import { repeated } from "./requestLimits.js";
import { sameWords } from "./resolve.js";
import { ALREADY_THERE, FAILED, statusAnswer, taskCount } from "./statusChangeResult.js";
import { agentNamed, isNoOneAgent, isOneOf } from "./taskHolder.js";
import { LEFT_TO_REVIEW, asShown, earlierMove, mayMove, moveAll, namedTask, statusName } from "./taskMoves.js";
import { assigneeOf, taskTitle } from "./voiceRows.js";
import { heldTasks, sameProject } from "./wholeTaskList.js";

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

const unknownStatus = (argument, { columns, project }) => asPlan({ error: "unknown_status", from: [project.target.deviceId],
  hint: `Nothing was changed. "${argument}" is not a status of that project. Use one of these.`, choices: columns.map(({ name }) => name) });

/** `{ status }`, whose `has(task)` is true for the tasks that have it now. */
function statusNamed(value, held) {
  const column = columnNamed(value, held.columns);
  if (column) return { status: { words: column.name, has: (task) => taskStatus(task) === column.id } };
  if (isOneOf(UNFINISHED, value)) return { status: { words: "unfinished", has: (task) => !isFinished(task) } };
  return unknownStatus("status", held);
}

/** The one task named, and only if everything else said of it is true. */
async function namedOne(args, directory, lifetime) {
  const { refusal, ...found } = await oneTask(args, directory, lifetime);
  if (refusal) return asPlan(refusal);
  const { still, refusal: isNot } = saidOfTask(args, found, directory);
  const target = [taskTitle(found.entry.task), found.held.project.qualified].join(" · ");
  return isNot ? asPlan(isNot) : { held: found.held, fitting: [found.entry], still, target };
}

/** `{ still }`, which is true while the task is what the user said it was, or a
 * refusal when it isn't. */
function saidOfTask({ agent: who, status: now }, { held, entry, isIt }, directory) {
  const { agent, refusal: noAgent } = who ? agentNamed(who, directory) : {};
  const { status, refusal: noStatus } = now ? statusNamed(now, held) : {};
  if (noAgent || noStatus) return asPlan(noAgent ?? noStatus);
  const still = (task) => isIt(task) && (!agent || agent.has(assigneeOf({ ...entry, task }))) && (!status || status.has(task));
  return still(entry.task) ? { still } : asPlan(refused("task_is_not_that"));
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
  const { status, refusal: noStatus } = statusNamed(args.status, held);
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
  const answer = (outcomes) => statusAnswer(outcomes, { to: to.name, project });
  if (!moving.length) {
    const ended = answer(known)(SHORT_BYTES);
    return tried.length && !ended.error ? repeated(ended) : ended;
  }
  const executeWith = (how) => async (commit, fit = onItsOwn) => {
    plan.outcomes = [...await moveAll(moving, { to, still, columns, ...how }, { lifetime, account, commit }), ...known];
    return fit(answer(plan.outcomes));
  };
  const plan = {
    title: `Change ${taskCount(moving.length)} to ${to.name}`, target,
    confirmLabel: `Change ${taskCount(moving.length)}`,
    statusChanges: moving.map(({ task }) => ({ title: taskTitle(task), from: statusName(taskStatus(task), columns) })),
    detail: alsoSaid(groups, to),
    change: [to.id, project.key, ...moving.map(({ task }) => task.id).toSorted()], inPieces: true,
    revalidate: () => stillAsShown(moving, still, directory),
    execute: executeWith({ list: held.list }),
    // The user may have taken a while to approve it, so each task is read again.
    executeApproved: executeWith({ approved: true }),
  };
  return plan;
}

/** A refusal can name whatever voice was told of, and so is about all of its devices. */
export async function statusChangePlan(args, directory, lifetime, account) {
  const plan = await planOf(args, directory, lifetime, account);
  return plan.error && !isNamed(plan) ? { ...plan, from: directory.devices.map(({ id }) => id) } : plan;
}

async function planOf(args, directory, lifetime, account) {
  const tasks = await (args.task ? namedOne : describedTasks)(args, directory, lifetime);
  if (tasks.refusal) return tasks.refusal;
  const to = columnNamed(args.to, tasks.held.columns);
  if (!to) return unknownStatus("to", tasks.held).refusal;
  return tasks.fitting.length ? changePlan(tasks, to, directory, lifetime, account) : nothingFits(tasks, to);
}
