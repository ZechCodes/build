// Finds the one task that a change is for. Every way to read what was said is
// tried, and only a task that all of them together lead to alone is changed.
// More than one is a question, and a name that is only close is never taken.

import { refused } from "./refusals.js";
import { nearNames } from "./resolve.js";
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

/* ---- an ID ---- */

/** The task that an ID was given for, whatever it is called and wherever it is. */
async function taskById(args, directory, lifetime) {
  const found = directory.resolve(args.task, ["tasks"]);
  if (!found.row) return asRefusal(directory.refuse(found));
  const { project = found.row, refusal: noProject } = projectNamed(args.project, directory);
  if (noProject) return asRefusal(noProject);
  const { held, refusal: notHeld } = await heldTasks(project, directory, lifetime);
  if (notHeld) return asRefusal(notHeld);
  const entry = held.entries.find(isTaskOf(found.row, held));
  return entry ? { held, entry, isIt: () => true } : asRefusal(refused("task_not_there", held.project.name));
}

/* ---- the words for a task ---- */

const isTaskOf = (row, { project }) => ({ task }) => task.id === row.target.taskId && sameProject(project.target)(row);

/** The project at hand: the one said, or else open or the only one. There may be
 * none, but while it isn't sure which one is open, the task may be in either. */
function projectAtHand(said, directory) {
  if (said) return projectNamed(said, directory);
  const { project, refusal } = projectOpen(directory);
  return { project, refusal: refusal?.error === "missing_target" ? null : refusal, none: refusal };
}

/** Each project whose tasks tell what was meant, with its list as its device has
 *it now: the one at hand, which is also that of the task on screen, and any that
 * the words name. All of them have to be read, because each may hold a task that
 * was meant. Only a project said on its own rules the others out. */
async function listsRead({ project: said }, { readings }, directory, lifetime) {
  const { project: atHand, refusal, none } = projectAtHand(said, directory);
  if (refusal) return asRefusal(refusal);
  const isNamed = (project) => readings.some((reading) => reading.project === nameKey(project.name));
  const isMeant = (project) => !project.target.archived && isNamed(project);
  const others = said ? [] : directory.sources.projects.filter((project) => isMeant(project) && !(atHand && sameProject(atHand.target)(project)));
  if (!atHand && !others.length) return asRefusal(none);
  const read = await Promise.all([atHand, ...others].filter(Boolean).map(async (project) =>
    ({ ...await heldTasks(project, directory, lifetime), atHand: project === atHand })));
  const failed = read.find((list) => list.refusal);
  return failed ? asRefusal(failed.refusal) : { lists: read, isLimited: Boolean(said) };
}

/** Whether a reading is about this project: the one it names, or the one at hand. */
const isAbout = ({ held, atHand }, { project }) => project ? project === nameKey(held.project.name) : atHand;
const saysOnlyTitle = ({ title, number, project }) => title !== undefined && !number && !project;

/** The tasks of one list that were said, `by` which readings, and those that
 * make it a question. */
function saidOn(list, { readings, row }, isLimited) {
  const { held } = list;
  const about = readings.filter((reading) => isAbout(list, reading));
  const abroad = list.atHand || isLimited ? [] : readings.filter(saysOnlyTitle);
  const isRow = row ? isTaskOf(row, held) : () => false;
  return held.entries.map((entry) => {
    const isSaid = (reading) => reading.onScreen ? isRow(entry) : fitsWords(entry.task, reading);
    return { held, entry, by: about.filter((reading) => !reading.asks && isSaid(reading)), isUnsure: [...about, ...abroad].some(isSaid) };
  }).filter(({ isUnsure }) => isUnsure);
}

const rowsOf = (found, { sources }) => found.flatMap(({ held, entry }) => sources.tasks.filter((row) => isTaskOf(row, held)(entry)));

const isListed = (row, lists) => lists.some(({ held }) => sameProject(held.project.target)(row));

/** Tasks of that title in the projects that weren't read, as far as the app holds them. */
const elsewhere = (readings, lists, { sources }) => sources.tasks.filter((row) => !isListed(row, lists)
  && readings.some((reading) => saysOnlyTitle(reading) && fitsWords({ title: row.name }, reading)));

/** No task has the number that was said. */
function noSuchNumber({ number, project: name }, { lists, isLimited }, directory) {
  const list = lists.find(({ held }) => nameKey(held.project.name) === name) ?? ((isLimited || directory.onlyProject) && lists[0]);
  if (list) return asRefusal(refused("no_such_number", { number, project: list.held.project.name }));
  return notInOpenProject(directory.sources.tasks.filter((row) => String(row.number) === number && !isListed(row, lists)), directory);
}

const entriesOf = (lists) => lists.flatMap(({ held }) => held.entries.map((entry) => ({ held, entry })));
const numbered = (lists, number) => entriesOf(lists).filter(({ entry }) => fitsWords(entry.task, { number }));

/** "#2 Paint the fence" where task 2 is called something else: that one, and
 * those of that title. */
function otherTitle({ number, title }, { lists }, directory) {
  const atHand = lists.filter((list) => list.atHand);
  const ofNumber = numbered(atHand, number);
  return ofNumber.length > 0 && severalFit(rowsOf([...ofNumber, ...entriesOf(atHand).filter(({ entry }) => fitsWords(entry.task, { title }))], directory), directory);
}

/** Nothing is what was said. A number is spoken of as one, and near a title there
 * may be others to offer. */
function nothingSaid(value, { readings }, read, directory) {
  const numbers = readings.filter(({ number, asks }) => number && !asks);
  const placed = numbers.find(({ project }) => project);
  const titled = !placed && numbers.find(({ title }) => title !== undefined);
  if (numbers.length) return (titled && otherTitle(titled, read, directory)) || noSuchNumber(placed ?? numbers[0], read, directory);
  const near = nearNames(directory.sources.tasks.filter((row) => isListed(row, read.lists)), value);
  const isPlaced = read.isLimited || directory.onlyProject || readings.some(({ project }) => project);
  return near.length || isPlaced ? aboutTasks("no_exact_match", near, directory) : notInOpenProject([], directory);
}

/** The words lead to this one task alone. It has to have the number that was
 * said with a "#", whichever way it was found. */
function taken(hit, { signed }, { lists, isLimited }, directory) {
  if (signed && !fitsWords(hit.entry.task, { number: signed })) {
    const others = numbered(lists, signed);
    return others.length ? severalFit(rowsOf([hit, ...others], directory), directory)
      : asRefusal(refused("no_such_number", { number: signed, project: hit.held.project.name }));
  }
  // Others of that title may be in a project whose tasks voice doesn't look at.
  const isSure = isLimited || directory.holdsEveryProject || !hit.by.every(saysOnlyTitle);
  return isSure ? { ...hit, isIt: (task) => hit.by.some((reading) => fitsWords(task, reading)) } : askWhich("projects", directory);
}

/** The one task that what was said leads to, or what to ask instead. */
function theOne(value, said, read, directory) {
  const found = read.lists.flatMap((list) => saidOn(list, said, read.isLimited));
  const others = read.isLimited ? [] : elsewhere(said.readings, read.lists, directory);
  const [hit] = found;
  if (found.length + others.length === 1 && hit?.by.length) return taken(hit, said, read, directory);
  if (found.some(({ by }) => by.length)) return severalFit([...rowsOf(found, directory), ...others], directory);
  return said.points ? notOnScreen(said, read, directory) : noneSaid(value, said, { ...read, found, others }, directory);
}

/** The words only point, and the task on screen isn't where they say, or is gone. */
function notOnScreen({ readings, row }, { lists: [{ held }], isLimited }, directory) {
  const isThere = readings.some(({ onScreen, project }) => onScreen && (!project || project === nameKey(row.project)));
  return isThere ? asRefusal(refused("task_not_there", isLimited ? held.project.name : row.project)) : askWhich("tasks", directory);
}

/** Some tasks may be meant, but none was said for certain. */
function noneSaid(value, said, read, directory) {
  const { found, others } = read;
  if (!found.length && !others.length || said.readings.some(({ number, asks }) => number && !asks)) return nothingSaid(value, said, read, directory);
  return found.length ? severalFit([...rowsOf(found, directory), ...others], directory) : notInOpenProject(others, directory);
}

/** `{ held, entry, isIt }`: the task that was named, on the list of its project
 * as it was just read, and whether it still is what it was called. */
export async function oneTask(args, directory, lifetime) {
  if (directory.isId(args.task)) return taskById(args, directory, lifetime);
  const projects = directory.sources.projects.filter(({ target }) => !target.archived).map(({ name }) => name);
  const words = taskWords(args.task, projects);
  const isAtScreen = words.readings.some(({ onScreen }) => onScreen);
  if (isAtScreen && directory.openTasks) return asRefusal(directory.offering(refused("open_task_changed"), directory.openTasks));
  const said = { ...words, row: isAtScreen ? directory.onScreen.tasks : undefined };
  if (said.points && !said.row) return askWhich("tasks", directory);
  const { refusal, ...read } = await listsRead(args, said, directory, lifetime);
  if (refusal) return { refusal };
  return theOne(args.task, said, read, await directory.again(read.lists[0].held.project.target));
}
