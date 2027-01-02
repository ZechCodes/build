// UI projection only. The device cache and sync engine always retain all projects.
// Index by device first because project ids repeat across bridges.
import { notifyEach } from "./notifyEach.js";
import { deviceKey, splitDeviceKey } from "./deviceKey.js";
import { FEED_COLLECTIONS } from "./feedMerge.js";
import { openSpace, projectSpaceId, readSpaces, subscribeSpaces, supportsSpaces } from "./spaces.js";
import { workspaceDisplayName } from "./workspaceModel.js";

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
    return defaultOnly();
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

// Creation can navigate after the write commits but before the paced read.
// Keep the last published listing intact for comparison. Only the router
// waiting on a miss needs to hear about an unchanged read.
export function projectsListed(deviceId, retry) {
  const device = devices.get(deviceId);
  if (!device?.listed) return false;
  if (!device.pending) return true;
  if (retry) device.retry = retry;
  return false;
}

export function projectListChanging(deviceId) {
  const prior = devices.get(deviceId);
  if (prior) prior.pending = true;
}

const hasOtherSpaces = ({ spaces }) => spaces?.some(space => space.id !== "default") ?? false;

// Old history can outlive the project that owned it. It has only one
// possible home until another space or an unknown assignment exists.
export function defaultOnly() {
  const state = readSpaces();
  if (state.openId !== "default" || hasOtherSpaces(state)) return false;
  for (const device of devices.values()) {
    if (device.outside) return false;
  }
  return true;
}

export function projectVisible(deviceId, projectId) {
  const id = projectSpace(deviceId, projectId);
  return id ? id === readSpaces().openId : defaultOnly();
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

// A pending action can still write its result to the cache, but may no
// longer open a page, dialog or notice in this window.
let generation = 0;
export function spaceStillCurrent() {
  const starting = generation;
  return () => generation === starting;
}

// A push can beat the save response, and a paced feed read can follow it.
// Only the window that submitted General has this intent. Commit the switch
// when the new membership is installed, before painting either projection.
let move = null;
export function followProjectMove(deviceId, projectId, target, current) {
  const intent = { deviceId, projectId, target, current };
  move = intent;
  return () => { if (move === intent) move = null; };
}

function followAssignment(deviceId, membership) {
  if (move?.deviceId !== deviceId || membership.get(move.projectId) !== move.target) return false;
  if (!move.current()) return false;
  move.following = deviceKey(deviceId, move.projectId);
  openSpace(move.target);
  return true;
}

function publish(event) {
  if (event.switched || event.removed) {
    generation += 1;
    if (event.switched && move?.following) event.movedProject = move.following;
    move = null;
  }
  notifyEach(listeners, event);
}

export function watchSpaceSelection(redraw) {
  let current = readSpaces().openId;
  let others = hasOtherSpaces(readSpaces());
  return subscribeSpaces(state => {
    const switched = current !== state.openId;
    if (!switched && others === hasOtherSpaces(state)) return;
    current = state.openId;
    others = hasOtherSpaces(state);
    publish({ switched, removed: false });
    redraw?.();
  });
}

function projectMembership(projects) {
  return new Map((projects || []).map(row => [row.id || row.project_id, projectSpaceId(row)]));
}

// Refresh the index before anyone can receive the new snapshot. A move away
// has to dismiss retained views too, even if this window made no selection.
export function registerSpaceProjects(deviceId, projects, workspaces = [], rows = [], listed = true) {
  const prior = devices.get(deviceId);
  if (!prior && !projects) return;
  const only = defaultOnly();
  const membership = projectMembership(projects);
  const outside = [...membership.values()].some(id => id !== "default");
  if (projects) devices.set(deviceId, { projects, membership, workspaces, rows, listed, outside });
  else devices.delete(deviceId);
  if (unchangedList(prior, listed, membership)) {
    prior.retry?.();
    return;
  }
  publishAssignments(deviceId, prior, membership, only);
}

function publishAssignments(deviceId, prior, membership, only) {
  const removed = lostVisibleProject(prior, membership);
  if (removed && followAssignment(deviceId, membership)) return;
  publish({ switched: false, removed, deviceId: only === defaultOnly() ? deviceId : undefined });
}

function unchangedList(prior, listed, membership) {
  return prior?.listed === listed && prior.membership.size === membership.size
    && [...membership].every(([key, space]) => prior.membership.get(key) === space);
}

function lostVisibleProject(prior, membership) {
  if (!prior) return false;
  const { openId } = readSpaces();
  return [...prior.membership].some(([key, space]) => space === openId && membership.has(key) && membership.get(key) !== space);
}

// Resolve against the visible index first. For a miss, use only the keys
// needed to distinguish a private reference from ordinary unresolved prose.
function privateNames(device) {
  const { openId } = readSpaces();
  if (device.privateNames?.openId !== openId) device.privateNames = privateKeys(device, openId);
  return device.privateNames;
}

function privateKeys({ projects, membership, workspaces, rows }, openId) {
  const hidden = id => membership.has(id) && membership.get(id) !== openId;
  const project = new Set(), workspace = new Set(), agent = new Set();
  const agents = holder => holder?.agents?.forEach(row => agent.add(row.id));
  for (const row of projects) {
    const id = row.project_id || row.id;
    if (!hidden(id)) continue;
    addNames(project, id, row.name);
    agents(row.projectRoster);
  }
  for (const row of workspaces) {
    if (hidden(row.project_id)) addNames(workspace, row.workspace_id || row.id, workspaceDisplayName(row, ""));
  }
  for (const row of rows) {
    if (!hidden(row.project_id)) continue;
    agents(row);
    agents(row.run);
  }
  return { openId, project, workspace, agent, signature: JSON.stringify([[...project], [...workspace], [...agent]]) };
}

function addNames(keys, id, name) {
  if (id) keys.add(id.toLowerCase());
  if (name) keys.add(name.toLowerCase());
}

// A formerly unresolved name can turn private even when the visible feed
// stays identical. Include those changes in the markdown paint fingerprint.
export const privateReferenceSignature = () => [...devices.values()].map(device => privateNames(device).signature);

export function privateReference(ref) {
  const workspace = ref.workspace || (ref.kind === "workspace" && ref.name);
  if (workspace) return knownPrivately(keys => privateWorkspace(keys.workspace, workspace));
  if (ref.kind === "project") return knownPrivately(keys => keys.project.has(ref.name.toLowerCase()));
  if (ref.kind === "agent") return knownPrivately(keys => keys.agent.has(ref.id));
  return false;
}

function knownPrivately(matches) {
  for (const device of devices.values()) {
    if (matches(privateNames(device))) return true;
  }
  return false;
}

function privateWorkspace(keys, workspace) {
  let key = workspace.toLowerCase();
  while (key) {
    if (keys.has(key)) return true;
    const slash = key.lastIndexOf("/");
    if (slash < 0) break;
    key = key.slice(0, slash);
  }
  return false;
}
