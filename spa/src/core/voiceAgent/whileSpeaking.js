import { App } from "../../appState.js";
import { selectedChatPlace, selectedConversationKey } from "../conversationHost.js";
import { deviceKey } from "../deviceKey.js";
import { createOpenHistory } from "./openHistory.js";
import { livesIn } from "./voiceRows.js";

export const projectKeyOf = ({ deviceId, projectId }) => projectId ? deviceKey(deviceId, projectId) : null;
const workspaceKeyOf = ({ deviceId, projectId, workspaceId }) => workspaceId ? JSON.stringify([deviceId, projectId, workspaceId]) : null;
const taskKeyOf = ({ deviceId, taskId }) => taskId ? deviceKey(deviceId, taskId) : null;

const route = () => App.route ?? {};

/** The task on the page, or else the one whose chat is open. */
function openTaskKey() {
  const chat = selectedChatPlace();
  return taskKeyOf(route()) ?? (chat?.kind === "task" ? taskKeyOf(chat) : null);
}

/** The kinds voice hears about when another one was opened while the user spoke.
 * `unsure` ones are what "this agent" and "this project" point at: what the user
 * meant is the one that was open while they spoke. */
const LISTED = Object.entries({
  agents: { one: "agent", unsure: true, openKey: () => selectedConversationKey() ?? null, keyOf: ({ key }) => key,
    note: "The open chat changed after the user began speaking. If they said \"this agent\", ask which one they mean." },
  projects: { one: "project", unsure: true, openKey: () => projectKeyOf(route()), keyOf: ({ target }) => projectKeyOf(target),
    note: "The open project changed after the user began speaking. If they meant the project on screen, ask which one." },
  tasks: { one: "task", openKey: openTaskKey, keyOf: ({ target }) => taskKeyOf(target),
    note: "The open task changed after the user began speaking." },
  workspaces: { one: "workspace", openKey: () => workspaceKeyOf(route()), keyOf: ({ target }) => workspaceKeyOf(target),
    note: "The open workspace changed after the user began speaking." },
});

/** Remembers what was open when. "This task" is told apart by its page, and only
 * for a change. Reading another task is harmless. */
export function openHistories() {
  const histories = [...LISTED.map(([kind, { openKey }]) => [kind, createOpenHistory(openKey)]),
    ["taskPages", createOpenHistory(() => taskKeyOf(route()))]];
  return {
    note: () => histories.forEach(([, history]) => history.note()),
    /** For each kind, what was open since `time`. */
    since: (time) => Object.fromEntries(histories.map(([kind, history]) => [kind, history.since(time)])),
  };
}

/** What is open on screen, by kind. A place voice cannot see has no row here. */
function openVoiceRows(sources) {
  const { deviceId, projectId, workspaceId, taskId } = route();
  const sameProject = ({ target }) => deviceId === target.deviceId && projectId === target.projectId;
  const selected = selectedConversationKey();
  const project = sources.projects.find(sameProject);
  return {
    devices: sources.devices.find(({ place }) => place.deviceId === deviceId),
    environments: project && sources.environments.find((row) => livesIn(project, row)),
    projects: project,
    workspaces: sources.workspaces.find((row) => sameProject(row) && workspaceId === row.target.workspaceId),
    tasks: sources.tasks.find((row) => sameProject(row) && taskId === row.target.taskId),
    agents: sources.agents.find((row) => row.key === selected),
  };
}

/** The rows of these keys, in that order. One that voice can't see is left out. */
function rowsInOrder(rows, keyOf, keys) {
  const byKey = new Map(rows.map((row) => [keyOf(row), row]));
  return keys.map((key) => byKey.get(key)).filter(Boolean).filter((row, index, all) => row !== all[index - 1]);
}

/** What is open, where "this agent" and "this project" are those open while the
 * user spoke. Once one changed there is no such row, only those it could be.
 * `opened` tells of every kind that changed. */
export function openWhileSpeaking(sources, openSince) {
  const open = openVoiceRows(sources);
  const unsure = {};
  const opened = LISTED.filter(([kind]) => openSince[kind].changed).map(([kind, { keyOf, ...told }]) => {
    const { keys, seen, nothingBefore } = openSince[kind];
    if (told.unsure) {
      open[kind] = undefined;
      unsure[kind] = sources[kind].filter((row) => keys.includes(keyOf(row)));
    }
    return { ...told, kind, nothingBefore, nothingNow: seen.at(-1) === null, rows: rowsInOrder(sources[kind], keyOf, seen) };
  });
  return { open, unsure, opened };
}

/** The user's only project, which is the one they mean without naming it. There
 * is none when Build knows, or may not know, of another one. */
export function onlyProject({ sources, hidden, unloaded }, { projects: { keys } }) {
  const [project, ...others] = sources.projects.filter(({ target }) => !target.archived);
  const mayBeOther = others.length > 0 || hidden || unloaded.projects.length > 0;
  return project && !mayBeOther && keys.every((key) => key === projectKeyOf(project.target)) ? project : null;
}

/** The tasks "this task" could mean once another was opened while the user
 * spoke, and otherwise nothing. */
export const tasksOpenWhileSpeaking = (sources, { taskPages: { changed, keys } }) =>
  changed ? sources.tasks.filter(({ target }) => keys.includes(taskKeyOf(target))) : null;

/** The first of them, and the latest. */
const firstAndLatest = (rows, most) => rows.length <= most ? rows : rows.slice(0, 1).concat(rows.slice(1 - most));

const named = (field, changes) => changes.length ? { [field]: changes.map(({ one }) => one) } : {};

/** What the model hears of the changes: for each kind at most `most` of those
 * that were open, oldest first. Without room for any, only that it changed. */
export function openedContext(opened, describe, most) {
  if (!opened.length) return null;
  const lists = opened.map(({ kind, rows }) => [`${kind}_open_while_user_spoke`, (most ? firstAndLatest(rows, most) : []).map(describe)]);
  return { ...Object.fromEntries(lists),
    ...named("nothing_open_when_user_began", opened.filter(({ nothingBefore }) => nothingBefore)),
    ...named("nothing_open_now", opened.filter(({ nothingNow }) => nothingNow)),
    note: opened.map(({ note }) => note).join(" ") };
}
