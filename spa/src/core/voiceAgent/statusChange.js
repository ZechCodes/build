// Voice changes the status of one task, or of every task that fits what the user
// said. The model names a description, never a list: the app works out which
// tasks fit it, and changes those and no others.

import { captureDeviceGreeting, knownDeviceContext } from "../deviceContexts.js";
import { columnsOf, isFinished, taskStatus } from "../trackerModel.js";
import { SHORT_BYTES, onItsOwn } from "./listAnswers.js";
import { refused } from "./refusals.js";
import { repeated } from "./requestLimits.js";
import { sameVoiceTarget, sameWords } from "./resolve.js";
import { ALREADY_THERE, FAILED, statusAnswer, taskCount } from "./statusChangeResult.js";
import { agentNamed, isNoOneAgent, isOneOf } from "./taskHolder.js";
import { LEFT_TO_REVIEW, asShown, earlierMove, mayMove, moveAll, namedTask, statusName } from "./taskMoves.js";
import { fitsTitle, isAlsoTitle, isCalled, taskWords } from "./taskWords.js";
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

/** The project that a task's number or title means when none was said: the one
 * open on screen, or else the user's only one. */
function projectOpen(directory) {
  const found = directory.resolve(undefined, ["projects"], { orOpen: true, live: true });
  const project = found.row ?? (found.code === "missing_target" ? directory.onlyProject : null);
  return project ? { project } : asPlan(directory.refuse(found));
}

const isPlaceOf = ({ project, device }, place) => [project, device].some((name) => sameWords(name, place));
const isInAll = (row, places) => places.every((place) => isPlaceOf(row, place));

const askWhich = (kind, directory) => asPlan(directory.refuse(directory.resolve(undefined, [kind], { live: true })));
const notFound = (directory, choices = []) =>
  asPlan(directory.refuse({ code: "no_exact_match", kinds: ["tasks"], rows: [], choices }));
const severalFit = (rows, directory) =>
  asPlan(directory.refuse({ code: "ambiguous", named: true, kinds: ["tasks"], rows, choices: rows }));
/** Says that the open project has no such task, and offers those in others. */
const notInOpenProject = (choices, directory) =>
  asPlan(directory.refuse({ code: "task_not_in_open_project", kinds: ["tasks"], rows: [], choices }));

/** The task that an ID or the screen gives, which is one task whatever it is
 * called and wherever it is. Nothing for a number or a title. */
function certainTask(value, meaning, directory) {
  if (meaning.isId) {
    const found = directory.resolve(value, ["tasks"]);
    return found.row ? { row: found.row } : asPlan(directory.refuse(found));
  }
  if (!meaning.points) return {};
  if (meaning.onScreen && directory.openTasks) {
    return asPlan({ ...refused("open_task_changed"), choices: directory.openTasks.map(directory.describe) });
  }
  // Only "this task" is the one on screen. "It" may be something they spoke of.
  const row = meaning.onScreen && directory.onScreen.tasks;
  return row && isInAll(row, meaning.said) ? { row } : askWhich("tasks", directory);
}

/** Which project the task is in, and the task itself where that is certain. */
function placeOf({ task: value, project }, meaning, directory) {
  if (meaning.unclear) return notFound(directory);
  const { row, refusal } = certainTask(value, meaning, directory);
  if (refusal) return { refusal };
  if (project) return { ...projectNamed(project, directory), row };
  if (row) return { project: row, row };
  // Others of that title may be in a project whose tasks voice doesn't look at.
  if (meaning.byTitle && !directory.holdsEveryProject) return askWhich("projects", directory);
  return projectOpen(directory);
}

const rowsOf = (entries, { project }, directory) => {
  const ids = new Set(entries.map(({ task }) => task.id));
  return directory.sources.tasks.filter(sameProject(project.target)).filter(({ target }) => ids.has(target.taskId));
};

function noSuchNumber({ project: named }, { number, said }, { project }, directory) {
  if (named || directory.onlyProject) return asPlan(refused("no_such_number", { number, project: project.name }));
  return notInOpenProject(directory.sources.tasks.filter((row) => String(row.number) === number && isInAll(row, said)), directory);
}

/** The task with the number that was said. Another one whose title is what was
 * said makes it a question, and so does a title that isn't the numbered task's. */
function numbered(args, meaning, held, directory) {
  const { name: project, device } = held.project;
  const entry = isInAll({ project, device }, meaning.said) && held.entries.find(({ task }) => String(task.number) === meaning.number);
  if (!entry) return noSuchNumber(args, meaning, held, directory);
  const alike = held.entries.filter((other) => other !== entry && isAlsoTitle(other.task.title, args.task, meaning));
  if (!alike.length && fitsTitle(entry.task.title, [project, device], meaning)) return { entry };
  return severalFit(rowsOf([entry, ...alike], held, directory), directory);
}

/** No task there is called what was said: `found` is what that led to there,
 * and `everywhere` in all projects. */
function notTitled(namedOne, found, everywhere, directory) {
  if (found.row && namedOne) return notFound(directory);
  if (namedOne || found.named) return asPlan(directory.refuse(found));
  return notInOpenProject(everywhere.row ? [everywhere.row] : everywhere.named ? everywhere.choices : [], directory);
}

/** The task of the title that was said, unless another project has one too. */
function titled({ task: value, project: named }, held, directory) {
  const found = directory.resolve(value, ["tasks"], { within: sameProject(held.project.target), complete: true });
  const everywhere = named ? found : directory.resolve(value, ["tasks"], { complete: true });
  const entry = found.row && isCalled(found.row, value) && held.entries.find(({ task }) => task.id === found.row.target.taskId);
  if (!entry) return notTitled(Boolean(named || directory.onlyProject), found, everywhere, directory);
  const others = [everywhere.row, ...everywhere.choices ?? []].filter((other) => other && !sameVoiceTarget(other, found.row));
  const isOnlyOne = everywhere.row && !others.length;
  return isOnlyOne ? { entry, byTitle: true } : severalFit([found.row, ...others], directory);
}

/** The task the user named, on the project's list as it was just read. A task
 * that is called "Open" makes that word a question. */
function foundOnList(args, { row, meaning, held }, directory) {
  if (!row) return meaning.number ? numbered(args, meaning, held, directory) : titled(args, held, directory);
  const isAlike = (other) => meaning.points && sameWords(other.name, args.task) && !sameVoiceTarget(other, row);
  const alike = directory.sources.tasks.filter(isAlike);
  if (alike.length) return severalFit([row, ...alike], directory);
  const entry = sameProject(held.project.target)(row) && held.entries.find(({ task }) => task.id === row.target.taskId);
  return entry ? { entry } : asPlan(refused("task_not_there", held.project.name));
}

/** The one task named, and only if everything else said of it is true. It is
 * looked up once the whole list of its project was read, which may hold others
 * of that name. */
async function oneTask(args, directory, lifetime) {
  const meaning = directory.isId(args.task) ? { isId: true } : taskWords(args.task, directory.places);
  const { project, row, refusal } = placeOf(args, meaning, directory);
  if (refusal) return { refusal };
  const { held, refusal: notHeld } = await heldTasks(project, directory, lifetime);
  if (notHeld) return asPlan(notHeld);
  const { refusal: notThere, ...found } = foundOnList(args, { row, meaning, held }, await directory.again(project.target));
  if (notThere) return asPlan(notThere);
  const { still, refusal: isNot } = saidOfTask(args, found, held, directory);
  const target = [taskTitle(found.entry.task), held.project.qualified].join(" · ");
  return isNot ? asPlan(isNot) : { held, fitting: [found.entry], still, target };
}

/** `{ still }`, which is true while the task is what the user said it was, or a
 * refusal when it isn't. One found by its title has to keep that title. */
function saidOfTask({ agent: who, status: now }, { entry, byTitle }, held, directory) {
  const { agent, refusal: noAgent } = who ? agentNamed(who, directory) : {};
  const { status, refusal: noStatus } = now ? statusNamed(now, held.columns) : {};
  if (noAgent || noStatus) return asPlan(noAgent ?? noStatus);
  const still = (task) => (!byTitle || taskTitle(task) === taskTitle(entry.task))
    && (!agent || agent.has(assigneeOf({ ...entry, task }))) && (!status || status.has(task));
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
  const answer = (outcomes) => statusAnswer(outcomes, { to: to.name, project: project.name });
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

export async function statusChangePlan(args, directory, lifetime, account) {
  lifetime.request.alike(["change_task_status", ...Object.entries(args).toSorted().flat()], lifetime);
  const tasks = await (args.task ? oneTask : describedTasks)(args, directory, lifetime);
  if (tasks.refusal) return tasks.refusal;
  const to = columnNamed(args.to, tasks.held.columns);
  if (!to) return unknownStatus("to", tasks.held.columns).refusal;
  return tasks.fitting.length ? changePlan(tasks, to, directory, lifetime, account) : nothingFits(tasks, to);
}
