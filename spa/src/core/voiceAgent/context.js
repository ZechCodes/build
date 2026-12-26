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
import { ANSWER_BYTES, bytesAsRead, mostThatFit } from "./listAnswers.js";
import { createOpenHistory } from "./openHistory.js";
import { AT_ONCE } from "./replyRoom.js";
import { readScreen } from "./screen.js";
import { questionsOnScreen } from "./screenQuestions.js";
import { livesIn, placedRows } from "./voiceRows.js";

const PROJECT_LIMIT = 120;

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
  let feed = {};
  let revision = 1;
  let route = App.route;
  const histories = pointedAt.map(([kind, { openKey }]) => [kind, createOpenHistory(openKey)]);
  const moved = () => { revision += 1; route = App.route; histories.forEach(([, history]) => history.note()); };
  const stopFeed = subscribeFeed((value) => { feed = value; });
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

  return { revision: currentRevision, directory, dispose, openSince };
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

function pointedContext({ sources, alerts, onScreen, unsure, describe, sharedSelection }) {
  const { projects: project, workspaces: workspace, tasks, agents: agent } = onScreen;
  const task = tasks ?? sources.tasks.find((row) => row.key === selectedConversationKey());
  const selection = project && App.viewingContext.snapshot()?.items.find((item) => item.kind === "selection");
  const describeCurrent = (row) => row ? describe(row) : null;
  return {
    project: describeCurrent(project), workspace: describeCurrent(workspace),
    task: describeCurrent(task), agent: describeCurrent(agent),
    ...unsureContext(unsure, describe),
    selection: selection ? { start: selection.line_start, end: selection.line_end, ...(sharedSelection && { text: sharedSelection }) } : null,
    ...(alerts.everywhere && { requests_waiting_on_user: alerts.asks.length }),
  };
}

/** What is waiting on the user anywhere: how many, and which of them were `shown`. */
const waitingContext = (tasks, agents, shown) => ({
  tasks_waiting_on_user: tasks.length, ...(agents.length && { agents_waiting_on_user: agents.length }),
  waiting_tasks: shown.slice(0, tasks.length), ...(agents.length && { waiting_agents: shown.slice(tasks.length) }),
});

/** What the user is looking at, from what the app holds. Room goes first to the
 * questions on screen, then to what is waiting elsewhere. It is as long as can
 * be given at once, or longer if that holds every question to be told of. */
export async function currentBuildContext(directory) {
  const { places, shown: screen } = await readScreen(directory);
  const questions = await questionsOnScreen(places, directory);
  const context = { status: "looked_up", ...pointedContext(directory), ...screen };
  const [tasks, agents] = [directory.sources.tasks, directory.sources.agents].map((rows) => rows.filter((row) => row.waiting));
  const waiting = [...tasks, ...agents].map(directory.describe);
  const rows = questions?.rows ?? [];

  function answerIn(room) {
    const answerWith = (asked, shown) => ({ ...context, ...asked, ...waitingContext(tasks, agents, shown) });
    const asked = questions?.pack((packed) => bytesAsRead(answerWith(packed, [])) <= room);
    return mostThatFit(waiting, (shown) => answerWith(asked, shown), room);
  }
  const holdsAll = (answer) => bytesAsRead(answer) <= AT_ONCE && (answer.questions_on_screen ?? []).length === rows.length;

  return (limit = ANSWER_BYTES) => {
    const brief = answerIn(Math.min(limit, AT_ONCE));
    const answer = holdsAll(brief) ? brief : answerIn(limit);
    return { ...answer, onShared: () => directory.giveRequests(rows, answer.questions_on_screen ?? []) };
  };
}
