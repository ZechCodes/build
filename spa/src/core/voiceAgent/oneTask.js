// Finds the one task that a change is for. Every way to read what was said is
// tried, and only a task that all of them together lead to alone is changed.
// More than one is a question, and a name that is only close is never taken.

import { refused } from "./refusals.js";
import { nearNames, sameVoiceTarget } from "./resolve.js";
import { fitsWords, nameKey, taskWords } from "./taskWords.js";
import { heldTasks, sameProject } from "./wholeTaskList.js";

const asRefusal = (refusal) => ({ refusal });

export function projectNamed(value, directory) {
  if (!value) return {};
  const found = directory.resolve(value, ["projects"], { orOpen: true, live: true });
  return found.row ? { project: found.row } : asRefusal(directory.refuse(found));
}

/** The project that a task's number or title means when none was said: the one
 * open on screen, or else the user's only one. */
function projectOpen(directory) {
  const found = directory.resolve(undefined, ["projects"], { orOpen: true, live: true });
  const project = found.row ?? (found.code === "missing_target" ? directory.onlyProject : null);
  return project ? { project } : asRefusal(directory.refuse(found));
}

/* ---- what to say instead ---- */

const askWhich = (kind, directory) => asRefusal(directory.refuse(directory.resolve(undefined, [kind], { live: true })));
const aboutTasks = (code, choices, directory) =>
  asRefusal(directory.refuse({ code, named: code === "ambiguous", kinds: ["tasks"], rows: [], choices }));
const severalFit = (rows, directory) => aboutTasks("ambiguous", rows, directory);
/** Says that the open project has no such task, and offers those in others. */
const notInOpenProject = (rows, directory) => aboutTasks("task_not_in_open_project", rows, directory);

/* ---- an ID, or the task on screen ---- */

/** The task that an ID or the screen gives, whatever it is called and wherever it is. */
function certainRow(value, points, directory) {
  if (!points) {
    const found = directory.resolve(value, ["tasks"]);
    return found.row ? { row: found.row } : asRefusal(directory.refuse(found));
  }
  if (points.onScreen && directory.openTasks) return asRefusal(directory.offering(refused("open_task_changed"), directory.openTasks));
  // Only "this task" is the one on screen. "It" may be something they spoke of.
  const row = points.onScreen && directory.onScreen.tasks;
  const isThere = row && (!points.project || points.project === nameKey(row.project));
  return isThere ? { row } : askWhich("tasks", directory);
}

async function certainTask(args, points, directory, lifetime) {
  const { row, refusal } = certainRow(args.task, points, directory);
  if (refusal) return { refusal };
  const { project = row, refusal: noProject } = projectNamed(args.project, directory);
  if (noProject) return asRefusal(noProject);
  const { held, refusal: notHeld } = await heldTasks(project, directory, lifetime);
  if (notHeld) return asRefusal(notHeld);
  const now = await directory.again(project.target);
  // A task that is called "Open" makes that word a question.
  const alike = points ? now.sources.tasks.filter((other) => nameKey(other.name) === nameKey(args.task)
    && (!args.project || sameProject(project.target)(other)) && !sameVoiceTarget(other, row)) : [];
  if (alike.length) return severalFit([row, ...alike], now);
  const entry = sameProject(held.project.target)(row) && held.entries.find(({ task }) => task.id === row.target.taskId);
  return entry ? { held, entry, isIt: () => true } : asRefusal(refused("task_not_there", held.project.name));
}

/* ---- a number or a title ---- */

/** Each project whose tasks tell what was meant, with its list as its device has
 * it now: the one `at` hand, which is said, open or the only one, and any that
 * the words for the task name. Without a list of the open one the others still
 * count, and `unread` says why it is lacking. */
async function listsRead({ project: said }, readings, directory, lifetime) {
  const { project: atHand, refusal } = said ? projectNamed(said, directory) : projectOpen(directory);
  const isNamed = (row) => readings.some(({ project }) => project === nameKey(row.name));
  const named = said ? [] : directory.sources.projects.filter((row) => !row.target.archived && isNamed(row));
  const others = named.filter((row) => !atHand || !sameProject(atHand.target)(row));
  const [first, ...rest] = await Promise.all([atHand ? heldTasks(atHand, directory, lifetime) : asRefusal(refusal),
    ...others.map((row) => heldTasks(row, directory, lifetime))]);
  const needed = others.length && others.length === named.length ? rest : [first, ...rest];
  const failed = needed.find((list) => list.refusal);
  if (failed) return asRefusal(failed.refusal);
  return { atHand, unread: first.refusal, lists: [{ ...first, atHand: true }, ...rest].filter(({ held }) => held) };
}

/** Whether a reading is about this project: the one it names, or the one at hand. */
const isAbout = ({ held, atHand }, { project }) => project ? project === nameKey(held.project.name) : atHand;
const saysOnlyTitle = ({ number, project }) => !number && !project;

/** The tasks of one list that were said, `by` which readings, and those that
 * make it a question. */
function saidOn(list, readings, isLimited) {
  const { held } = list;
  const about = readings.filter((reading) => isAbout(list, reading));
  const abroad = list.atHand || isLimited ? [] : readings.filter(saysOnlyTitle);
  return held.entries.map((entry) => {
    const by = about.filter((reading) => !reading.asks && fitsWords(entry.task, reading));
    const isUnsure = [...about, ...abroad].some((reading) => fitsWords(entry.task, reading));
    return { held, entry, by, isUnsure };
  }).filter(({ isUnsure }) => isUnsure);
}

const rowsOf = (found, { sources }) => found.flatMap(({ held, entry }) =>
  sources.tasks.filter((row) => row.target.taskId === entry.task.id && sameProject(held.project.target)(row)));

const isListed = (row, lists) => lists.some(({ held }) => sameProject(held.project.target)(row));

/** Tasks in the projects that weren't read, as far as the app holds them, that
 * fit one of the `readings`. One without a project is about any other project by
 * its title only. */
const elsewhere = (readings, { lists, atHand }, { sources }) => sources.tasks.filter((row) => !isListed(row, lists)
  && readings.some((reading) => fitsWords({ number: row.number, title: row.name }, reading)
    && (saysOnlyTitle(reading) || (!reading.project && atHand && sameProject(atHand.target)(row)))));

/** No task has the number that was said. */
function noSuchNumber({ number, project: name }, { lists, isLimited }, directory) {
  const list = lists.find(({ held }) => nameKey(held.project.name) === name) ?? ((isLimited || directory.onlyProject) && lists[0]);
  if (list) return asRefusal(refused("no_such_number", { number, project: list.held.project.name }));
  return notInOpenProject(directory.sources.tasks.filter((row) => String(row.number) === number && !isListed(row, lists)), directory);
}

/** "#2 Paint the fence" where task 2 is called something else: that one, and
 * those of that title. */
function otherTitle({ number, title }, { lists }, directory) {
  const entries = lists.filter(({ atHand }) => atHand)
    .flatMap(({ held }) => held.entries.map((entry) => ({ held, entry })));
  const numbered = entries.filter(({ entry }) => fitsWords(entry.task, { number }));
  return numbered.length > 0 && severalFit(rowsOf([...numbered, ...entries.filter(({ entry }) => fitsWords(entry.task, { title }))], directory), directory);
}

/** Nothing is what was said. A number is spoken of as one, and near a title there
 * may be others to offer. */
function nothingSaid(value, readings, read, directory) {
  const numbers = readings.filter(({ number, asks }) => number && !asks);
  const placed = numbers.find(({ project }) => project);
  const signed = !placed && numbers.find(({ title }) => title !== undefined);
  if (numbers.length) return (signed && otherTitle(signed, read, directory)) || noSuchNumber(placed ?? numbers[0], read, directory);
  const near = nearNames(directory.sources.tasks.filter((row) => isListed(row, read.lists)), value);
  const isPlaced = read.isLimited || directory.onlyProject || readings.some(({ project }) => project);
  return near.length || isPlaced ? aboutTasks("no_exact_match", near, directory) : notInOpenProject([], directory);
}

/** The one task that what was said leads to, or what to ask instead. */
function theOne(value, readings, read, directory) {
  const { lists, unread, isLimited } = read;
  const found = lists.flatMap((list) => saidOn(list, readings, isLimited));
  const others = isLimited ? [] : elsewhere(readings, read, directory);
  const [hit] = found;
  if (found.length + others.length === 1 && hit?.by.length) {
    // Others of that title may be in a project whose tasks voice doesn't look at.
    const isSure = isLimited || directory.holdsEveryProject || !hit.by.every(saysOnlyTitle);
    return isSure ? { ...hit, isIt: (task) => hit.by.some((reading) => fitsWords(task, reading)) } : askWhich("projects", directory);
  }
  if (found.some(({ by }) => by.length)) return severalFit([...rowsOf(found, directory), ...others], directory);
  return unread ? asRefusal(unread) : noneSaid({ value, readings, found, others }, read, directory);
}

/** Some tasks may be meant, but none was said for certain. */
function noneSaid({ value, readings, found, others }, read, directory) {
  if (!found.length && !others.length || readings.some(({ number, asks }) => number && !asks)) return nothingSaid(value, readings, read, directory);
  return found.length ? severalFit([...rowsOf(found, directory), ...others], directory) : notInOpenProject(others, directory);
}

/** `{ held, entry, isIt }`: the task that was named, on the list of its project
 * as it was just read, and whether it still is what it was called. */
export async function oneTask(args, directory, lifetime) {
  const projects = directory.sources.projects.filter(({ target }) => !target.archived).map(({ name }) => name);
  const { points, readings } = directory.isId(args.task) ? {} : taskWords(args.task, projects);
  if (!readings) return certainTask(args, points, directory, lifetime);
  const { refusal, ...read } = await listsRead(args, readings, directory, lifetime);
  if (refusal) return { refusal };
  const now = await directory.again(read.lists[0].held.project.target);
  return theOne(args.task, readings, { ...read, isLimited: Boolean(args.project) }, now);
}
