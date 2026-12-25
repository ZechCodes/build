import { App } from "../../appState.js";
import { selectedConversationKey, subscribeConversation } from "../conversationHost.js";
import { shownDeviceName } from "../devicePolicy.js";
import { deviceKey } from "../deviceKey.js";
import { projectIsArchived } from "../archivedProjectModel.js";
import { environmentsAddress } from "../environmentCache.js";
import { globalSearchSources } from "../globalSearchSources.js";
import { readCached } from "../localCache.js";
import { onNavigationCommitted } from "../navigationLifetime.js";
import { navigationCatalog } from "../navigationModel.js";
import { subscribeFeed } from "../taskFeed.js";
import { readTasksRecord } from "../trackerCache.js";
import { alertsFor } from "./alertRequests.js";
import { mostThatFit } from "./listAnswers.js";
import { createOpenHistory } from "./openHistory.js";
import { livesIn, placedRows } from "./voiceRows.js";

const PROJECT_LIMIT = 120;
const TASK_CHAT = "task:";

/** What "this agent" and "this project" point at. What the user meant is the one
 * that was open while they spoke. */
const POINTED_AT = Object.freeze({
  agents: { openKey: () => selectedConversationKey() ?? null, keyOf: ({ key }) => key, field: "agents_open_while_user_spoke",
    note: "The open chat changed after the user began speaking. If they said \"this agent\", ask which one they mean." },
  projects: { openKey: () => projectKeyOf(App.route ?? {}), keyOf: ({ target }) => projectKeyOf(target), field: "projects_open_while_user_spoke",
    note: "The open project changed after the user began speaking. If they meant the project on screen, ask which one." },
});
const pointedAt = Object.entries(POINTED_AT);
const projectKeyOf = ({ deviceId, projectId }) => projectId ? deviceKey(deviceId, projectId) : null;

const deviceOf = (row) => row.deviceId ?? row.target?.deviceId;

export function voiceDevices(settings) {
  return App.devices.filter(({ id }) => settings.shareAcrossDevices || id === settings.provider?.deviceId);
}

export function voiceDeviceName(id) {
  return shownDeviceName(App.devices, id) || "Unknown device";
}

async function listTasks(project) {
  const held = await readTasksRecord(project.deviceId, project.id);
  return { project, tasks: held?.tasks ?? [], columns: held?.columns, cached: Boolean(held) };
}

/** At most two devices have in-flight reads. Projects on one device share
 * that lane and never cause a cross-device fallback. */
export async function fromDevices(ids, read) {
  const rows = [];
  for (let offset = 0; offset < ids.length; offset += 2) {
    rows.push(...await Promise.all(ids.slice(offset, offset + 2).map(read)));
  }
  return rows;
}

async function listEnvironments(deviceId) {
  const held = (await readCached(environmentsAddress(deviceId)))?.value;
  const known = Array.isArray(held);
  return { deviceId, known, rows: known ? held.map((row) => ({ ...row, deviceId })) : [] };
}

function scopeFeed(feed, deviceIds) {
  const include = (row) => deviceIds.includes(deviceOf(row));
  return { devices: feed.devices, ...Object.fromEntries(["projects", "workspaces", "items", "runs"]
    .map((field) => [field, (feed[field] ?? []).filter(include)])) };
}

function observed(feed, id, kinds) {
  return kinds.every((kind) => feed.devices?.[id]?.listKnowledge?.[kind]?.present === true);
}

async function projectTaskLists(projects, ids) {
  return (await fromDevices(ids, async (id) => {
    const rows = [];
    for (const project of projects.filter(({ deviceId }) => deviceId === id)) rows.push(await listTasks(project));
    return rows;
  })).flat();
}

/** The names of devices whose list of a kind Build has not saved yet. */
function unloadedDevices(feed, devices, environmentLists) {
  const lacking = (loaded) => devices.filter((device) => !loaded(device.id)).map(({ name }) => name);
  const noEnvironments = new Set(environmentLists.filter(({ known }) => !known).map(({ deviceId }) => deviceId));
  const projects = lacking((id) => observed(feed, id, ["projects"]));
  return {
    devices: [], projects, tasks: projects,
    environments: lacking((id) => !noEnvironments.has(id)),
    workspaces: lacking((id) => observed(feed, id, ["projects", "workspaces"])),
    agents: lacking((id) => observed(feed, id, ["projects", "workspaces"]) && feed.devices[id].resolutionReady),
  };
}

/** Retain only in memory. Route, selection and conversation changes retire
 * pending previews independently of catalog refreshes. */
export function createVoiceContext() {
  const watchers = new Set();
  const tellWatchers = (change) => watchers.forEach((watcher) => watcher(change));
  let feed = {};
  let revision = 1;
  let route = App.route;
  const histories = pointedAt.map(([kind, { openKey }]) => [kind, createOpenHistory(openKey)]);
  const moved = () => { revision += 1; route = App.route; histories.forEach(([, history]) => history.note()); tellWatchers("moved"); };
  const stopFeed = subscribeFeed((value) => { feed = value; tellWatchers("feed"); });
  const stopView = App.viewingContext.subscribe(moved);
  const stopChat = subscribeConversation(moved);
  window.addEventListener("hashchange", moved);

  const currentRevision = () => {
    if (App.route !== route) moved();
    return revision;
  };
  // Some pages open with no hashchange, or long after it. The app takes up the
  // new route as soon as it has said that it will.
  const stopNavigation = onNavigationCommitted(() => queueMicrotask(currentRevision));

  async function directory(settings, { tasks = false } = {}) {
    const devices = voiceDevices(settings).map(({ id }) => ({ id, name: voiceDeviceName(id) }));
    const ids = devices.map(({ id }) => id);
    const scoped = scopeFeed(feed, ids);
    const projects = scoped.projects.filter((project) => !projectIsArchived(project));
    const catalog = navigationCatalog(scoped, { devices: voiceDevices(settings), route: App.route });
    const [taskLists, environmentLists, alerts] = await Promise.all([
      tasks ? projectTaskLists(projects.slice(0, PROJECT_LIMIT), ids) : [], fromDevices(ids, listEnvironments), alertsFor(ids)]);
    const { uncachedProjects, ...rows } = globalSearchSources({ feed: scoped, catalog, taskLists });
    const environments = environmentLists.flatMap((list) => list.rows);
    return {
      devices, taskLists, alerts,
      hidden: devices.length < App.devices.length && `The user's settings let voice see only ${devices.map(({ name }) => name).join(", ") || "no device"}.`,
      sources: placedRows(rows, { devices, projects: scoped.projects, environments, taskLists, asking: alerts.asking }),
      unloaded: unloadedDevices(scoped, devices, environmentLists),
      projectsWithoutTasks: tasks ? uncachedProjects + Math.max(0, projects.length - PROJECT_LIMIT) : projects.length,
    };
  }

  function dispose() {
    stopFeed(); stopView(); stopChat(); stopNavigation();
    window.removeEventListener("hashchange", moved);
  }

  /** For each kind "this one" can point at, what was open since `time`. */
  const openSince = (time) => Object.fromEntries(histories.map(([kind, history]) => [kind, history.since(time)]));

  /** `watcher` hears "moved" when something else was opened, and "feed" when
   * what Build knows about it may have changed. */
  function watch(watcher) {
    watchers.add(watcher);
    return () => watchers.delete(watcher);
  }

  /** The same until something else is opened. */
  const place = () => {
    const { deviceId, projectId, workspaceId, taskId } = App.route ?? {};
    return JSON.stringify([deviceId, projectId, workspaceId, taskId, selectedConversationKey()]);
  };

  /** Whether what is open could be a task, which takes longer to look up. */
  const taskIsOpen = () => Boolean(App.route?.taskId || selectedConversationKey()?.startsWith(TASK_CHAT));

  return { revision: currentRevision, directory, dispose, openSince, watch, place, taskIsOpen };
}

/** What is open on screen, by kind. A place voice cannot see has no row here. */
function openVoiceRows(sources) {
  const route = App.route;
  const sameProject = ({ target }) => route?.deviceId === target.deviceId && route?.projectId === target.projectId;
  const selected = selectedConversationKey();
  const project = sources.projects.find(sameProject);
  return {
    devices: sources.devices.find(({ place }) => place.deviceId === route?.deviceId),
    environments: project && sources.environments.find((row) => livesIn(project, row)),
    projects: project,
    workspaces: sources.workspaces.find((row) => sameProject(row) && route.workspaceId === row.target.workspaceId),
    tasks: sources.tasks.find((row) => sameProject(row) && route.taskId === row.target.taskId),
    agents: sources.agents.find((row) => row.key === selected),
  };
}

/** The task whose conversation is open, for when no task page is. */
const taskInChat = ({ tasks }) => tasks.find((row) => row.key === selectedConversationKey());

/** What is open, where "this agent" and "this project" are those open while the
 * user spoke. Once one changed there is no such row, only those it could be. */
export function openWhileSpeaking(sources, openSince) {
  const open = openVoiceRows(sources);
  const unsure = {};
  for (const [kind, { keyOf }] of pointedAt) {
    const { changed, keys } = openSince[kind];
    if (!changed) continue;
    open[kind] = undefined;
    unsure[kind] = sources[kind].filter((row) => keys.includes(keyOf(row)));
  }
  return { open, unsure };
}

/** What the model hears when it cannot be told which one is meant. */
function unsureContext(unsure, describe) {
  const changed = pointedAt.filter(([kind]) => unsure[kind]);
  if (!changed.length) return null;
  return { ...Object.fromEntries(changed.map(([kind, { field }]) => [field, unsure[kind].slice(-4).map(describe)])),
    note: changed.map(([, { note }]) => note).join(" ") };
}

/** Everything open since `openSince`, and whether some of it has no row here:
 * a place voice may not see, or one Build has yet to load. */
export function shownOnScreen(sources, openSince) {
  const { open, unsure } = openWhileSpeaking(sources, openSince);
  const tasks = open.tasks ?? taskInChat(sources);
  const { projectId, workspaceId, taskId } = App.route ?? {};
  const seen = (kind, isOpen, ...rows) => unsure[kind] ? unsure[kind].length > 0 : !isOpen || rows.some(Boolean);
  const known = seen("projects", projectId, open.projects) && seen("workspaces", workspaceId, open.workspaces)
    && seen("tasks", taskId, open.tasks) && seen("agents", selectedConversationKey(), open.agents, tasks);
  return { open: { ...open, tasks }, unsure, unseen: !known };
}

export function currentBuildContext({ sources, alerts, onScreen, unsure, describe, sharedSelection }) {
  const { projects: project, workspaces: workspace, tasks, agents: agent } = onScreen;
  const task = tasks ?? taskInChat(sources);
  const selection = project && App.viewingContext.snapshot()?.items.find((item) => item.kind === "selection");
  const [waiting, asking] = [sources.tasks, sources.agents].map((rows) => rows.filter((row) => row.waiting));
  const describeCurrent = (row) => row ? describe(row) : null;
  const context = {
    project: describeCurrent(project), workspace: describeCurrent(workspace),
    task: describeCurrent(task), agent: describeCurrent(agent),
    ...unsureContext(unsure, describe),
    selection: selection ? { start: selection.line_start, end: selection.line_end, ...(sharedSelection && { text: sharedSelection }) } : null,
    ...(alerts.everywhere && { requests_waiting_on_user: alerts.asks.length }),
    tasks_waiting_on_user: waiting.length, ...(asking.length && { agents_waiting_on_user: asking.length }),
  };
  return mostThatFit([...waiting, ...asking].map(describe), (shown) => ({ status: "looked_up", ...context,
    waiting_tasks: shown.slice(0, waiting.length), ...(asking.length && { waiting_agents: shown.slice(waiting.length) }) }));
}
