import { App } from "../../appState.js";
import { selectedConversationKey, subscribeConversation } from "../conversationHost.js";
import { shownDeviceName } from "../devicePolicy.js";
import { projectIsArchived } from "../archivedProjectModel.js";
import { environmentsAddress } from "../environmentCache.js";
import { globalSearchSources } from "../globalSearchSources.js";
import { readCached } from "../localCache.js";
import { navigationCatalog } from "../navigationModel.js";
import { subscribeFeed } from "../taskFeed.js";
import { readTasksRecord } from "../trackerCache.js";
import { createOpenChats } from "./openChats.js";
import { livesIn, placedRows } from "./voiceRows.js";

const PROJECT_LIMIT = 120;
const CHAT_CHANGED = "The open chat changed after the user began speaking. If they said \"this agent\", ask which one they mean.";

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
async function fromDevices(ids, read) {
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
  const openChats = createOpenChats(() => selectedConversationKey() ?? null);
  const moved = () => { revision += 1; route = App.route; openChats.note(); };
  const stopFeed = subscribeFeed((value) => { feed = value; });
  const stopView = App.viewingContext.subscribe(moved);
  const stopChat = subscribeConversation(moved);
  window.addEventListener("hashchange", moved);

  const currentRevision = () => {
    if (App.route !== route) moved();
    return revision;
  };

  async function directory(settings, { tasks = false } = {}) {
    const devices = voiceDevices(settings).map(({ id }) => ({ id, name: voiceDeviceName(id) }));
    const ids = devices.map(({ id }) => id);
    const scoped = scopeFeed(feed, ids);
    const projects = scoped.projects.filter((project) => !projectIsArchived(project));
    const catalog = navigationCatalog(scoped, { devices: voiceDevices(settings), route: App.route });
    const [taskLists, environmentLists] = await Promise.all([
      tasks ? projectTaskLists(projects.slice(0, PROJECT_LIMIT), ids) : [], fromDevices(ids, listEnvironments)]);
    const { uncachedProjects, ...rows } = globalSearchSources({ feed: scoped, catalog, taskLists });
    const environments = environmentLists.flatMap((list) => list.rows);
    return {
      devices, taskLists,
      hidden: devices.length < App.devices.length && `The user's settings let voice see only ${devices.map(({ name }) => name).join(", ") || "no device"}.`,
      sources: placedRows(rows, { devices, projects: scoped.projects, environments, taskLists }),
      unloaded: unloadedDevices(scoped, devices, environmentLists),
      projectsWithoutTasks: tasks ? uncachedProjects + Math.max(0, projects.length - PROJECT_LIMIT) : projects.length,
    };
  }

  function dispose() {
    stopFeed(); stopView(); stopChat();
    window.removeEventListener("hashchange", moved);
  }

  return { revision: currentRevision, directory, dispose, chatsSince: openChats.since };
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

/** What is open, where "this agent" is the one whose chat was open while the
 * user spoke. Once that changed there is no such agent, only those it could be. */
export function openWhileSpeaking(sources, { changed, chats }) {
  const open = openVoiceRows(sources);
  if (!changed) return { open };
  return { open: { ...open, agents: undefined }, agentsWhileSpeaking: sources.agents.filter(({ key }) => chats.includes(key)) };
}

export function currentBuildContext({ sources, onScreen, agentsWhileSpeaking, describe, sharedSelection }) {
  const { projects: project, workspaces: workspace, tasks, agents: agent } = onScreen;
  const task = tasks ?? sources.tasks.find((row) => row.key === selectedConversationKey());
  const selection = project && App.viewingContext.snapshot()?.items.find((item) => item.kind === "selection");
  const describeCurrent = (row) => row ? describe(row) : null;
  return {
    project: describeCurrent(project), workspace: describeCurrent(workspace),
    task: describeCurrent(task), agent: describeCurrent(agent),
    ...(agentsWhileSpeaking && { agents_open_while_user_spoke: agentsWhileSpeaking.slice(-4).map(describe), note: CHAT_CHANGED }),
    selection: selection ? { start: selection.line_start, end: selection.line_end, ...(sharedSelection && { text: sharedSelection }) } : null,
    tasks_waiting_on_user: sources.tasks.filter(({ waiting }) => waiting).length,
  };
}
