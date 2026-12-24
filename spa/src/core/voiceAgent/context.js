import { App } from "../../appState.js";
import { selectedConversationKey, subscribeConversation } from "../conversationHost.js";
import { shownDeviceName } from "../devicePolicy.js";
import { projectIsArchived } from "../archivedProjectModel.js";
import { globalSearchSources } from "../globalSearchSources.js";
import { navigationCatalog } from "../navigationModel.js";
import { subscribeFeed } from "../taskFeed.js";
import { readTasksRecord } from "../trackerCache.js";

export const PAGE_SIZE = 5;
const PROJECT_LIMIT = 120;

const deviceOf = (row) => row.deviceId ?? row.target?.deviceId;

export function voiceDevices(settings) {
  return App.devices.filter(({ id }) => settings.shareAcrossDevices || id === settings.provider?.deviceId);
}

export function voiceDeviceName(id) {
  return shownDeviceName(App.devices, id) || "Unknown device";
}

export function displayText(text, limit = 120) {
  if (typeof text !== "string") return "";
  let remaining = limit;
  let result = "";
  for (const char of text) {
    const point = char.codePointAt(0);
    remaining -= point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
    if (remaining < 0) break;
    result += char;
  }
  return result;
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

function scopeFeed(feed, deviceIds) {
  const include = (row) => deviceIds.includes(deviceOf(row));
  return { devices: feed.devices, ...Object.fromEntries(["projects", "workspaces", "items", "runs"]
    .map((field) => [field, (feed[field] ?? []).filter(include)])) };
}

function observed(feed, id, kinds) {
  return kinds.every((kind) => feed.devices?.[id]?.listKnowledge?.[kind]?.present === true);
}

export function qualifyVoiceRow(row) {
  const device = voiceDeviceName(row.target.deviceId);
  if (row.kind === "task") {
    const title = row.number ? `#${row.number} ${row.name}` : row.name;
    const project = row.badge?.name || row.target.projectId;
    return { ...row, device, qualified: [title, project, device].filter(Boolean).join(" · ") };
  }
  const project = row.target.kind === "project" ? "" : row.target.projectName ?? row.target.project;
  const qualified = [row.name, project, device].filter(Boolean).join(" · ");
  return { ...row, device, qualified };
}

async function projectTaskLists(projects, ids) {
  return (await fromDevices(ids, async (id) => {
    const rows = [];
    for (const project of projects.filter(({ deviceId }) => deviceId === id)) rows.push(await listTasks(project));
    return rows;
  })).flat();
}

/** Retain only in memory. Route, selection and conversation changes retire
 * handles and pending previews independently of catalog refreshes. */
export function createVoiceContext() {
  let feed = {};
  let revision = 1;
  let route = App.route;
  const moved = () => { revision += 1; route = App.route; };
  const stopFeed = subscribeFeed((value) => { feed = value; });
  const stopView = App.viewingContext.subscribe(moved);
  const stopChat = subscribeConversation(moved);
  window.addEventListener("hashchange", moved);

  const currentRevision = () => {
    if (App.route !== route) moved();
    return revision;
  };

  async function directory(settings, { tasks = false } = {}) {
    const devices = voiceDevices(settings);
    const ids = devices.map(({ id }) => id);
    const scoped = scopeFeed(feed, ids);
    const projects = scoped.projects.filter((project) => !projectIsArchived(project));
    const catalog = navigationCatalog(scoped, { devices, route: App.route });
    const taskLists = tasks ? await projectTaskLists(projects.slice(0, PROJECT_LIMIT), ids) : [];
    const sources = globalSearchSources({ feed: scoped, catalog, taskLists });
    for (const key of ["agents", "tasks", "projects", "workspaces"]) sources[key] = sources[key].map(qualifyVoiceRow);
    return {
      devices, sources, taskLists,
      projectsKnown: ids.every((id) => observed(scoped, id, ["projects"])),
      workspacesKnown: ids.every((id) => observed(scoped, id, ["workspaces"])),
      agentsKnown: ids.every((id) => observed(scoped, id, ["projects", "workspaces"]) && scoped.devices[id].resolutionReady),
      tasksKnown: tasks && projects.length <= PROJECT_LIMIT && sources.uncachedProjects === 0,
      missingProjects: sources.uncachedProjects + Math.max(0, projects.length - PROJECT_LIMIT),
    };
  }

  function dispose() {
    stopFeed(); stopView(); stopChat();
    window.removeEventListener("hashchange", moved);
  }

  return { revision: currentRevision, directory, dispose };
}

export function publicRow(row, handles, revision) {
  const safe = { name: displayText(row.name), kind: row.kind,
    device: displayText(row.device, 64), handle: handles.hold(row, revision) };
  if (row.number) safe.number = row.number;
  if (row.status) safe.status = displayText(row.status, 48);
  if (row.requestId) safe.request = displayText(row.text, 160);
  return safe;
}

/** What is open on screen, by kind. A place voice cannot see has no row here. */
export function openVoiceRows(sources) {
  const route = App.route;
  const sameProject = ({ target }) => route?.deviceId === target.deviceId && route?.projectId === target.projectId;
  const selected = selectedConversationKey();
  return {
    projects: sources.projects.find(sameProject),
    workspaces: sources.workspaces.find((row) => sameProject(row) && route.workspaceId === row.target.workspaceId),
    tasks: sources.tasks.find((row) => sameProject(row) && route.taskId === row.target.taskId),
    agents: sources.agents.find((row) => row.key === selected),
  };
}

export function currentBuildContext(directory, describe, revision, sharedSelection) {
  const { sources, taskLists } = directory;
  const { projects: project, workspaces: workspace, tasks: task, agents: agent } = openVoiceRows(sources);
  const conversation = agent ?? sources.tasks.find((row) => row.key === selectedConversationKey());
  const outstanding = new Set(taskLists.flatMap(({ tasks }) => tasks.filter((row) => row.has_pending_asks).map(({ id }) => id)));
  const selection = project && App.viewingContext.snapshot()?.items.find((item) => item.kind === "selection");
  const describeCurrent = (row) => row ? describe(row) : null;
  return {
    version: 1, revision, cached: true,
    project: describeCurrent(project), workspace: describeCurrent(workspace),
    task: describeCurrent(task), conversation: describeCurrent(conversation),
    selection: selection ? { kind: "selection", start: selection.line_start, end: selection.line_end, ...(sharedSelection && { text: sharedSelection }) } : null,
    outstanding: sources.tasks.filter((row) => outstanding.has(row.target.taskId)).slice(0, PAGE_SIZE)
      .map((row) => ({ number: row.number, handle: describe(row).handle })),
  };
}
