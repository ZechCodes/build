// UI projection only. The device cache and sync engine always retain all projects.
// Index by device first because project ids repeat across bridges.
import { splitDeviceKey } from "./deviceKey.js";
import { FEED_COLLECTIONS } from "./feedMerge.js";
import { projectSpaceId, readSpaces, subscribeSpaces, supportsSpaces } from "./spaces.js";

const devices = new Map();
const listeners = new Set();

export const allProjects = deviceId => devices.get(deviceId)?.projects || [];
export function visibleProjects(projects, deviceId) {
  const { openId } = readSpaces();
  if (!deviceId) return projects.filter(project => projectSpaceId(project) === openId);
  return projects.filter(row => {
    if (row.space_id && projectSpaceId(row) !== openId) return false;
    const id = projectSpace(deviceId, row.id || row.project_id);
    if (id) return id === openId;
    if (row.space_id) return projectSpaceId(row) === openId;
    return !supportsSpaces(deviceId) && openId === "default";
  });
}
export const newProjectFields = deviceId => supportsSpaces(deviceId) ? { space_id: readSpaces().openId } : {};
export const spaceDraftKey = (key = "") => {
  const { openId } = readSpaces();
  return openId === "default" ? key : JSON.stringify([openId, key]);
};

export function spaceChoices() {
  const { spaces, openId } = readSpaces();
  const choices = new Map(spaces.map(space => [space.id, space]));
  function include(id) {
    if (!choices.has(id)) choices.set(id, { id, name: "Locked space", locked: true });
  }
  for (const { membership } of devices.values()) membership.forEach(include);
  include(openId);
  return [...choices.values()];
}

export function projectSpace(deviceId, projectId) {
  return devices.get(deviceId)?.membership.get(projectId);
}

export function workspaceProject(deviceId, workspaceId) {
  const rows = devices.get(deviceId)?.workspaces;
  return rows?.find(row => (row.workspace_id || row.id) === workspaceId)?.project_id;
}

// Never infer Default from a missing owner on a bridge with space support.
// Older bridges can supply board rows before their project list.
export function projectVisible(deviceId, projectId) {
  const id = projectSpace(deviceId, projectId);
  if (id) return id === readSpaces().openId;
  return !supportsSpaces(deviceId) && readSpaces().openId === "default";
}

export function projectKeyVisible(key) {
  const owner = splitDeviceKey(key);
  return !owner || projectVisible(owner.deviceId, owner.projectId);
}

export function spaceFeed(deviceId, snapshot) {
  const visible = { ...snapshot };
  const belongs = row => {
    const id = row.project_id || row.routing?.project_id;
    return id ? projectVisible(deviceId, id) : projectKeyVisible(row.projectKey);
  };
  for (const field of FEED_COLLECTIONS) {
    if (!snapshot[field]) continue;
    visible[field] = field === "projects" ? visibleProjects(snapshot.projects) : snapshot[field].filter(belongs);
  }
  return visible;
}

export function subscribeSpaceView(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function publish(event) {
  for (const listener of [...listeners]) listener(event);
}

export function watchSpaceSelection(redraw) {
  let current = readSpaces().openId;
  return subscribeSpaces(({ openId }) => {
    if (openId === current) return;
    current = openId;
    publish({ switched: true, removed: false });
    redraw?.();
  });
}

// Refresh the index before anyone can receive the new snapshot. A move away
// has to dismiss retained views too, even if this window made no selection.
export function registerSpaceProjects(deviceId, projects, workspaces = [], rows = []) {
  const prior = devices.get(deviceId);
  if (!prior && !projects) return;
  const membership = new Map((projects || []).map(row => [row.id || row.project_id, projectSpaceId(row)]));
  if (projects) devices.set(deviceId, { projects, membership, workspaces, rows });
  else devices.delete(deviceId);
  if (sameMembership(prior?.membership, membership)) return;
  const removed = Boolean(projects && lostVisibleProject(prior, membership));
  publish({ switched: false, removed, deviceId });
}

function sameMembership(before, after) {
  return before?.size === after.size && [...after].every(([key, space]) => before.get(key) === space);
}

function lostVisibleProject(prior, membership) {
  if (!prior) return false;
  const { openId } = readSpaces();
  return [...prior.membership].some(([key, space]) => space === openId && membership.get(key) !== space);
}

// A named reference usually falls back to its literal spelling when a link
// cannot be resolved. Keep private names out of that fallback and its tooltip.
export function privateReference(ref) {
  const workspace = ref.workspace || (ref.kind === "workspace" && ref.name);
  if (!workspace && ref.kind !== "project" && ref.kind !== "agent") return false;
  const { openId } = readSpaces();
  for (const device of devices.values()) {
    if (hiddenTarget(device, openId, ref, workspace)) return true;
  }
  return false;
}

function hiddenTarget({ projects, membership, workspaces, rows }, openId, ref, workspace) {
  const hidden = id => membership.has(id) && membership.get(id) !== openId;
  if (workspace) return workspaces.some(row => hidden(row.project_id)
    && namesRow(workspace, row, row.workspace_id || row.id));
  if (ref.kind === "project") return projects.some(row => hidden(row.project_id || row.id)
    && namesRow(ref.name, row, row.project_id || row.id));
  return hiddenAgent(ref.id, projects, rows, hidden);
}

function hiddenAgent(id, projects, rows, hidden) {
  const found = holder => holder?.agents?.some(agent => agent.id === id);
  return projects.some(project => hidden(project.id || project.project_id) && found(project.projectRoster))
    || rows.some(row => hidden(row.project_id) && (found(row) || found(row.run)));
}

function namesRow(said, row, id) {
  const key = said.toLowerCase();
  return [id, row.name].some(name => name && (key === name.toLowerCase() || key.startsWith(name.toLowerCase() + "/")));
}
