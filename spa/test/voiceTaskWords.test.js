// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://127.0.0.1:9443/app/"}
// Small projects with awkward titles and names, and many ways to say a task.
// Voice may change a task only if no reading of the words leads to another one
// (#2040). What the words can mean is stated here the other way round from the
// app: as everything that may be said for a task.
import { expect, it } from "vitest";
import { taskBridge, voiceFeed, voiceOn, voiceSettings } from "./voiceTaskFixture.js";
import { deviceId } from "./voiceBridgeFixture.js";
import { columns, task as wireTask } from "./trackerWireFixture.js";
import { App } from "../src/appState.js";
import { deviceKey } from "../src/core/deviceKey.js";
import { movedTaskFields } from "../src/core/trackerStatusWrite.js";
import { writeTasksRecord } from "../src/core/trackerCache.js";

const TITLES = ["Ads", "No ads", "The ads", "Ads task", "Task ads", "Open", "Task", "The", "No", "Log", "Log in", "1", "2", "Task 2", "No. 1", "The 2",
  "2 ads", "1 log", "Factor 1", "Phase 2", "Garden", "Garden 2", "Garden ads", "Ads in Garden", "2 in Garden", "In Garden", "Open 2", "1.2", "12",
  "This", "This task", "The open task", "Current", "It", "This task in Garden", "#2 release", "#3 Ads", "#1", "2 release", "Fix #3", "4 in Garden"];
const PLACES = ["Garden", "Garden 2", "2 Factor", "Phase 2", "The Garden", "Ads", "Task", "Open", "No", "In Garden", "Log in", "2", "The 1"];
const NUMBERS = [1, 2, 3];

/* ---- the rule, as what may be said for a task ---- */

/** Case, punctuation and blanks say nothing, but two numbers stay apart. */
const heard = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/(?<=\d) (?=\d)/gu, ".").replaceAll(" ", "");
const numbersSaid = (number) => ["", "the "].flatMap((the) => ["", "task "].flatMap((task) => ["", "number ", "no. "].map((no) => `${the}${task}${no}${number}`)));
const isNumber = (text) => numbersSaid(/\d*$/u.exec(text)[0]).some((said) => heard(said) === heard(text)) && /\d$/u.test(text);
const titlesSaid = (title) => ["", "the "].flatMap((the) => [`${the}${title}`, `${the}task ${title}`, `${the}${title} task`, `task ${the}${title}`])
  .filter((said) => !isNumber(said));

/** A number and a project, in the ways that say one task, and all of them. */
const inPlaceSaid = (number, place) => numbersSaid(number).flatMap((said) =>
  [`${said} ${place}`, `${said} in ${place}`, `${place} ${said}`, `the ${place} ${said}`]);
const inPlaceHeard = (number, place) => [...inPlaceSaid(number, place),
  ...numbersSaid(number).flatMap((said) => [`task ${place} ${said}`, `the task ${place} ${said}`])];

/** What names this task for certain, after a "#" or without one. */
function saysTask({ number, title, place, isHome }, signed) {
  if (signed) return [`${number} ${place}`, `${number} in ${place}`, ...(isHome ? [`${number}`, `${number} ${title}`] : [])];
  return [...inPlaceSaid(number, place), ...titlesSaid(title).map((said) => `${said} in ${place}`), ...(isHome ? titlesSaid(title) : [])];
}

/** What could be meant for it too, and so leaves another task uncertain. */
const mayMeanTask = (task) => [...saysTask(task, true), ...saysTask(task, false), ...titlesSaid(task.title), ...inPlaceHeard(task.number, task.place),
  ...(task.isHome ? numbersSaid(task.number).map((said) => `${said} ${task.title}`) : [])];

const says = (lines, value) => lines.map(heard).includes(heard(value));
const withoutPlace = (value, place) => value.toLowerCase().endsWith(` in ${place.toLowerCase()}`) ? value.slice(0, -` in ${place}`.length) : value;

const onlyPoints = (text) => /^(?:\W*\b(?:the|open|task|this|that|it|one|current|currently))+\W*$/iu.test(text) && !/^(?:\W*the)+\W*$/iu.test(text);
/** Everything that may be said for the task on screen. */
const ON_SCREEN = ["", "the "].flatMap((the) => ["this", "open", "current", "currently open"].flatMap((word) =>
  ["", " task", " one"].map((noun) => `${the}${word}${noun}`)));

/** The one task that may be changed for `value`, or nothing. It may be in
 * `places`, and point at one in any of `allPlaces`. A project whose list can't
 * be read has tasks that nobody knows of. */
function theTask(value, tasks, { places, allPlaces, unread }) {
  const named = places.filter((place) => withoutPlace(value, place) !== value
    || (value.match(/\d+/gu) ?? []).some((number) => says(inPlaceHeard(number, place), value)));
  if (unread && (unread.isHome || (!isNumber(value) && named.includes(unread.place)))) return undefined;
  const signed = /#\W*(\d+)/u.exec(value)?.[1];
  const possible = tasks.filter((task) => isSaid(value, task, mayMeanTask(task)));
  const [task] = possible;
  if (possible.length !== 1 || (signed && signed !== `${task.number}`)) return undefined;
  return isSaid(value, task, points(value, allPlaces) ? [] : saysTask(task, value.startsWith("#"))) ? task : undefined;
}

const points = (value, places) => [value, ...places.map((place) => withoutPlace(value, place))].some(onlyPoints);

/** Whether `value` is one of the `lines`, or points at this task on screen. */
function isSaid(value, { number, place, isHome, isOpen }, lines) {
  if (isNumber(value)) return isHome && says(numbersSaid(number), value);
  return says(lines, value) || (isOpen && says([...ON_SCREEN, ...ON_SCREEN.map((said) => `${said} in ${place}`)], value));
}

/* ---- the projects, and what is said ---- */

/** Mulberry32: the same worlds on every run. */
function randomly(seed) {
  let state = seed;
  const next = () => {
    state = (state + 0x6D2B79F5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  const take = (from, count) => {
    const left = [...from];
    return Array.from({ length: count }, () => left.splice(Math.floor(next() * left.length), 1)[0]);
  };
  return { next, take };
}

/** Everything that could be said here, right or wrong: words that point, a
 * number after a "#", and the rest. */
function sayings(titles, places) {
  const inEach = (said) => [...said, ...places.flatMap((place) => said.map((words) => `${words} in ${place}`))];
  const withEach = (numbers) => numbers.flatMap((number) => [number, ...titles.map((title) => `${number} ${title}`),
    ...places.flatMap((place) => [`${number} in ${place}`, `${number} ${place}`, `${place} ${number}`, `the ${place} ${number}`, `task ${place} ${number}`])]);
  const signs = ["#", "# ", "the #", "task #", "Task#", "the task #", "number #", "task no. #"];
  return [
    inEach([...ON_SCREEN, "it", "that one", "the task", "This task!"]),
    withEach([...NUMBERS, 4].flatMap((number) => signs.map((sign) => `${sign}${number}`))),
    [...inEach(titles.flatMap((title) => [title, `the ${title}`, `task ${title}`, `the ${title} task`])),
      ...withEach(NUMBERS.flatMap((number) => [`${number}`, `task ${number}`, `the task no. ${number}`]))],
  ].map((said) => [...new Set(said)]);
}

const project = (id, name) => ({ ...voiceFeed().projects[0], key: `${deviceId}:${id}`, projectKey: deviceKey(deviceId, id), id, projectId: id, name });

const IDS = ["relay", "orchard"];

/** Two projects of two tasks. */
async function world({ take }) {
  const places = take(PLACES, 2);
  const tasks = IDS.flatMap((id, at) => take(NUMBERS, 2).map((number, nth) =>
    ({ id: `${id}-${number}`, projectId: id, place: places[at], number, title: take(TITLES, 2)[nth] })));
  const server = taskBridge(...tasks.map(({ id, projectId, number, title }) =>
    ({ task: wireTask({ id, number, title, project_id: projectId, status: "backlog" }), timeline: [] })));
  const held = (projectId) => [...server.tasks.values()].map(({ task }) => structuredClone(task)).filter((task) => task.project_id === projectId);
  Object.assign(server, { moved: [], unread: null });
  Object.assign(server.operations, {
    "tasks.columns": async () => ({ columns: columns() }),
    "tasks.list": async ({ project_id }) => {
      if (project_id === server.unread) throw new Error("unavailable");
      return { tasks: held(project_id), next_cursor: null };
    },
    "tasks.update": async ({ task_id: id, status }) => {
      server.moved.push(id);
      return { task: { ...structuredClone(server.tasks.get(id).task), ...movedTaskFields(status) } };
    },
  });
  voiceSettings().permissions.status = "always";
  voiceFeed().projects = IDS.map((id, at) => project(id, places[at]));
  const call = await voiceOn(server);
  for (const id of IDS) await writeTasksRecord(deviceId, id, { tasks: held(id), columns: columns() });
  return { call, server, tasks, places };
}

/** What is on screen: a project, one of its tasks, or neither. */
function show({ projectId, id } = {}) {
  App.route = projectId ? { name: id ? "task" : "project", deviceId, projectId, ...(id && { taskId: id }) } : { name: "inbox" };
  window.dispatchEvent(new Event("hashchange"));
}

const oneOf = (random, choices) => random.take(choices, 1)[0];

it.each(Array.from({ length: 24 }, (_, seed) => seed + 1))("changes only the one task that the words can mean, in world %s", async (seed) => {
  const random = randomly(seed);
  const { call, server, tasks, places } = await world(random);
  const wrong = [];
  // All tools find a project the same way, which asks between "Garden" and "The
  // Garden", and between one called "Open" and the open one.
  const isPlain = new Set(["Open", ...places].map((place) => place.replace(/^the /iu, ""))).size > places.length;
  const placeOf = (id) => places[IDS.indexOf(id)];
  for (const value of sayings([...new Set(tasks.map(({ title }) => title))], places).flatMap((said) => random.take(said, 20))) {
    const open = oneOf(random, [undefined, { projectId: "relay" }, { projectId: "relay" }, ...tasks]);
    const within = random.next() < 0.25 && isPlain ? oneOf(random, IDS) : undefined;
    const home = within ?? open?.projectId;
    const unread = random.next() < 0.3 ? oneOf(random, IDS) : undefined;
    const known = tasks.filter(({ projectId }) => !within || projectId === within)
      .map((task) => ({ ...task, isHome: task.projectId === home, isOpen: task.id === open?.id }));
    show(open);
    server.moved.length = 0;
    server.unread = unread;
    const answer = await call("change_task_status", { to: "Done", task: value, ...(within && { project: placeOf(within) }) });
    const expected = theTask(value, known, { places: within ? [placeOf(within)] : places, allPlaces: places,
      unread: unread && (!within || unread === within) && { place: placeOf(unread), isHome: unread === home } });
    const moved = tasks.filter(({ id }) => server.moved.includes(id));
    // These two hold whatever else the words can mean.
    const signed = /#\W*(\d+)/u.exec(value)?.[1];
    const isOtherNumber = signed && moved.some(({ number }) => `${number}` !== signed);
    const isUnread = moved.length && unread && (unread === home || (!within && value.endsWith(` in ${placeOf(unread)}`)));
    if (server.moved.join() !== (expected?.id ?? "") || isOtherNumber || isUnread) {
      wrong.push({ value, open: open?.id ?? open?.projectId, within, unread, moved: server.moved.join(), expected: expected?.id, error: answer.error });
    }
  }
  expect({ tasks: wrong.length ? tasks : [], wrong }).toEqual({ tasks: [], wrong: [] });
});
