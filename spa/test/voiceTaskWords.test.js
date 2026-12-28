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
import { movedTaskFields } from "../src/core/trackerBoardModel.js";
import { writeTasksRecord } from "../src/core/trackerCache.js";

const TITLES = ["Ads", "No ads", "The ads", "Ads task", "Task ads", "Open", "Task", "The", "No", "Log", "Log in", "1", "2", "Task 2", "No. 1", "The 2",
  "2 ads", "1 log", "Factor 1", "Phase 2", "Garden", "Garden 2", "Garden ads", "Ads in Garden", "2 in Garden", "In Garden", "Open 2", "1.2", "12"];
const PLACES = ["Garden", "Garden 2", "2 Factor", "Phase 2", "The Garden", "Ads", "Task", "Open", "No", "In Garden", "Log in", "2", "The 1"];
const NUMBERS = [1, 2, 3];

/* ---- the rule, as what may be said for a task ---- */

/** Case, punctuation and blanks say nothing, but two numbers stay apart. */
const heard = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/(?<=\d) (?=\d)/gu, ".").replaceAll(" ", "");
const numbersSaid = (number) => ["", "the "].flatMap((the) => ["", "task "].flatMap((task) => ["", "number ", "no. "].map((no) => `${the}${task}${no}${number}`)));
const isNumber = (text) => numbersSaid(/\d*$/u.exec(text)[0]).some((said) => heard(said) === heard(text)) && /\d$/u.test(text);
const onlyPoints = (text) => /\b(?:open|task)\b/iu.test(text) && /^(?:\W*\b(?:the|open|task)\b)+\W*$/iu.test(text);
const titlesSaid = (title) => ["", "the "].flatMap((the) => [`${the}${title}`, `${the}task ${title}`, `${the}${title} task`, `task ${the}${title}`])
  .filter((said) => !isNumber(said) && !onlyPoints(said));

/** What names this task for certain, after a "#" or without one. */
function saysTask({ number, title, place, isHome }, signed) {
  const numbered = signed ? [`${number}`] : numbersSaid(number);
  const placed = numbered.flatMap((said) => [`${said} ${place}`, `${said} in ${place}`]);
  if (signed) return [...placed, ...(isHome ? [...numbered, `${number} ${title}`] : [])];
  const after = numbered.flatMap((said) => [`${place} ${said}`, `the ${place} ${said}`]);
  return [...placed, ...after, ...titlesSaid(title).map((said) => `${said} in ${place}`), ...(isHome ? titlesSaid(title) : [])];
}

/** What could be meant for it too, and so leaves another task uncertain. */
const mayMeanTask = (task) => [...saysTask(task, true), ...saysTask(task, false), ...titlesSaid(task.title),
  ...numbersSaid(task.number).flatMap((said) => [`task ${task.place} ${said}`, `the task ${task.place} ${said}`,
    ...(task.isHome ? [`${said} ${task.title}`] : [])])];

const withoutPlace = (value, place) => value.toLowerCase().endsWith(` in ${place.toLowerCase()}`) ? value.slice(0, -` in ${place}`.length) : value;

/** The one task that may be changed for `value`, or nothing. */
function theTask(value, tasks) {
  if (isNumber(value)) return tasks.find(({ number, isHome }) => isHome && numbersSaid(number).map(heard).includes(heard(value)));
  if (onlyPoints(value) || tasks.some(({ place }) => onlyPoints(withoutPlace(value, place)))) return undefined;
  const says = (lines) => lines.map(heard).includes(heard(value));
  const possible = tasks.filter((task) => says(mayMeanTask(task)));
  return possible.length === 1 && says(saysTask(possible[0], value.startsWith("#"))) ? possible[0] : undefined;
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

/** Everything that could be said here, right or wrong. */
function sayings(titles, places) {
  const numbers = NUMBERS.flatMap((number) => [`${number}`, `#${number}`, `task ${number}`, `the task no. ${number}`]);
  const names = titles.flatMap((title) => [title, `the ${title}`, `task ${title}`, `the ${title} task`]);
  return [...new Set([...numbers, ...names,
    ...numbers.flatMap((number) => [...titles.map((title) => `${number} ${title}`), ...places.flatMap((place) => [`${number} in ${place}`, `${number} ${place}`])]),
    ...places.flatMap((place) => [...names.map((name) => `${name} in ${place}`),
      ...numbers.flatMap((number) => [`${place} ${number}`, `the ${place} ${number}`, `task ${place} ${number}`])])])];
}

const project = (id, name) => ({ ...voiceFeed().projects[0], key: `${deviceId}:${id}`, projectKey: deviceKey(deviceId, id), id, projectId: id, name });

/** Two projects of two tasks, the first one open on screen. */
async function world({ take }) {
  const places = take(PLACES, 2);
  const ids = ["relay", "orchard"];
  const tasks = ids.flatMap((id, at) => take(NUMBERS, 2).map((number, nth) =>
    ({ id: `${id}-${number}`, projectId: id, place: places[at], number, title: take(TITLES, 2)[nth] })));
  const server = taskBridge(...tasks.map(({ id, projectId, number, title }) =>
    ({ task: wireTask({ id, number, title, project_id: projectId, status: "backlog" }), timeline: [] })));
  const held = (projectId) => [...server.tasks.values()].map(({ task }) => structuredClone(task)).filter((task) => task.project_id === projectId);
  server.moved = [];
  Object.assign(server.operations, {
    "tasks.columns": async () => ({ columns: columns() }),
    "tasks.list": async ({ project_id }) => ({ tasks: held(project_id), next_cursor: null }),
    "tasks.update": async ({ task_id: id, status }) => {
      server.moved.push(id);
      return { task: { ...structuredClone(server.tasks.get(id).task), ...movedTaskFields(status) } };
    },
  });
  voiceSettings().permissions.status = "always";
  voiceFeed().projects = ids.map((id, at) => project(id, places[at]));
  const call = await voiceOn(server);
  for (const id of ids) await writeTasksRecord(deviceId, id, { tasks: held(id), columns: columns() });
  App.route = { name: "project", deviceId, projectId: "relay" };
  window.dispatchEvent(new Event("hashchange"));
  return { call, server, tasks, places };
}

it.each(Array.from({ length: 24 }, (_, seed) => seed + 1))("changes only the one task that the words can mean, in world %s", async (seed) => {
  const random = randomly(seed);
  const { call, server, tasks, places } = await world(random);
  const wrong = [];
  // All tools find a project the same way, which asks between "Garden" and "The Garden".
  const isPlain = new Set(places.map((place) => place.replace(/^the /iu, ""))).size === places.length;
  const said = sayings([...new Set(tasks.map(({ title }) => title))], places);
  for (const value of random.take(said, 60)) {
    const within = random.next() < 0.25 && isPlain ? tasks[0] : undefined;
    const known = tasks.filter(({ projectId }) => !within || projectId === within.projectId).map((task) => ({ ...task, isHome: task.projectId === "relay" }));
    server.moved.length = 0;
    const answer = await call("change_task_status", { to: "Done", task: value, ...(within && { project: within.place }) });
    const expected = theTask(value, known)?.id;
    if (server.moved.join() !== (expected ?? "")) wrong.push({ value, within: within?.place, moved: server.moved.join(), expected, error: answer.error });
  }
  expect({ tasks: wrong.length ? tasks : [], wrong }).toEqual({ tasks: [], wrong: [] });
});
