// What a written reference names, out of the caches a surface already holds.
//
// #56 landed the two halves either side of this one: core/markdownRefs.js says
// what a reference IS (`#42`, `@workspace:build`, `@agent:…`, `[[ws:path#L10]]`)
// and core/markdownLinks.js says which route each kind opens. Between them sits
// the question neither can answer — WHICH task is #42, which workspace is
// called build — and that is a question about this device, this project and
// what has been read here. This file answers it, and nothing else does.
//
// Every answer comes from a cache the surface is already painting from: the
// project's task list, the feed's workspaces, and the agents the assignee
// picker names (core/trackerAssignee.js). Nothing here reads, fetches or
// awaits — a paint cannot — so a reference to something this client has never
// read stays the words the agent typed, which is the same thing that happens
// when there is no resolver at all. A link to nowhere is worse than prose.
//
// Pure: no DOM, no cache, no router.

import { projectAgentName } from "./agentName.js";
import { workspaceDisplayName } from "./workspaceModel.js";
import { workspaceAgents, assignableAgents } from "./trackerAssignee.js";
import { deviceKey } from "./deviceKey.js";
import { resolveReviewFileReference } from "./reviewFileReference.js";

/** The id a project's own agent is minted under — it stands in no workspace,
 *  so it is reached on the project's own page (core/markdownLinks.js). */
const PROJECT_AGENT_PREFIX = "project-";

const sameText = (left, right) =>
  String(left || "").trim().toLowerCase() === String(right || "").trim().toLowerCase();

// ─── The whole account's index (#229) ────────────────────────────────────────
//
// What follows answers for everything this client has read — every machine,
// every project — so a reference to another project's workspace resolves too,
// and every surface answers the same way because they all ask the same index
// (core/referenceIndex.js). It is only caches: the feed, and the task lists
// the tracker has written.
//
// Each answer is one of three things. A place is a link. For tasks, `null`
// requires an authoritative bounded point miss: the reader is told so
// (core/markdownLinks.js). `undefined` means nothing here can tell — no
// project to read `#42` in, a task list never read — and the reference is left
// as the words that were typed, exactly as before there was an index.

const idOf = (row) => row.workspace_id || row.id;

/** The (device, project) a key names, as a route writes it. */
const placeOfKey = (projectKey) => {
  const seam = String(projectKey || "").indexOf("/");
  return { deviceId: projectKey.slice(0, seam), projectId: projectKey.slice(seam + 1) };
};

/** One source directory of a workspace, by the id a route carries and the
 *  name a reader writes. */
const directoryOf = (directory) => ({ sourceId: directory.source_id || "", name: directory.name || "" });

/** One workspace, as every answer about it reads. */
const workspaceEntry = (workspace) => ({
  ...placeOfKey(workspace.projectKey),
  projectKey: workspace.projectKey,
  workspaceId: idOf(workspace),
  name: workspaceDisplayName(workspace),
  directories: (workspace.directories || []).map(directoryOf).filter((directory) => directory.sourceId),
});

/** Every agent standing in a workspace, by id, out of the feed's agent digests
 *  — the same grouping and labels the assignee picker and the rail use. */
function agentsOf(feed, workspaces) {
  const agents = new Map();
  const byWorkspace = new Map(workspaces.map((workspace) => [workspace.workspaceId, workspace]));
  const projectKeys = new Set(workspaces.map((workspace) => workspace.projectKey));
  for (const projectKey of projectKeys) {
    for (const group of workspaceAgents(feed, projectKey)) {
      const workspace = byWorkspace.get(group.workspaceId);
      for (const agent of group.agents) agents.set(agent.id, { workspace, name: agent.label });
    }
  }
  return agents;
}

function projectAgentsOf(feed) {
  const agents = new Map();
  for (const project of feed?.projects || []) {
    for (const group of assignableAgents(feed, project.projectKey).filter((group) => group.kind === "project")) {
      if (group.pinnedAgentId) {
        agents.set(JSON.stringify([project.projectKey, group.pinnedAgentId]), {
          ...placeOfKey(project.projectKey), agentId: group.pinnedAgentId, name: group.coordinatorName,
        });
      }
      for (const agent of group.agents) {
        agents.set(JSON.stringify([project.projectKey, agent.id]), { ...placeOfKey(project.projectKey), agentId: agent.id, name: agent.label });
      }
    }
  }
  return agents;
}

/**
 * What the index is built from, laid out once for every question asked of it.
 *
 * `feed` is the merge every surface reads (core/taskFeed.js). `tasks` is each
 * project's task list by its account-wide key, as core/trackerCache.js holds it.
 * Built once per change to either, so a paint that renders a hundred messages
 * asks a hundred cheap questions rather than rebuilding a hundred indexes.
 */
const projectRostersOf = (feed) => new Map((feed?.projects || []).filter((project) => project.projectRoster)
  .map((project) => [project.projectKey, project.projectRoster]));

const taskSources = ({ tasks = {}, taskLookups = {}, taskRowReads = {} }) => ({ tasks: tasks || {}, taskLookups, taskRowReads });

export function referenceTables({ feed = null, reviews = {}, ...taskOptions } = {}) {
  const workspaces = (feed?.workspaces || []).filter((workspace) => workspace.projectKey).map(workspaceEntry);
  const projects = (feed?.projects || []).filter((project) => project.projectKey).map((project) => ({
    ...placeOfKey(project.projectKey), projectKey: project.projectKey, name: String(project.name || project.id || ""),
  }));
  return { workspaces, projects, agents: agentsOf(feed, workspaces), projectAgents: projectAgentsOf(feed), projectRosters: projectRostersOf(feed),
    ...taskSources(taskOptions), reviews, held: Boolean(feed) };
}

/** The one row a reader meant, out of those that answer to what they wrote:
 *  the reader's own project first, then the rest of the account where the
 *  answer is unambiguous. Two workspaces called "fixes" in two other projects
 *  is a guess, and a guess is not a link. */
function nearest(rows, projectKey) {
  const here = rows.find((row) => row.projectKey === projectKey);
  if (here) return here;
  return rows.length === 1 ? rows[0] : null;
}

/** Rows that answer to an id exactly, or else to a name in any case. */
function answering(rows, said, idField) {
  const byId = rows.filter((row) => row[idField] === said);
  return byId.length ? byId : rows.filter((row) => sameText(row.name, said));
}

/** A directory of one workspace by its name or its source id. */
const directoryNamed = (workspace, said) =>
  workspace.directories.find((directory) => directory.sourceId === said || sameText(directory.name, said)) || null;

/** `<workspace>` or `<workspace>/<directory>`: the whole text as a workspace's
 *  name first, since a name may hold a slash, and only then split at the last
 *  slash into a workspace and one of its directories. */
function workspaceAt(tables, said, projectKey) {
  const whole = nearest(answering(tables.workspaces, said, "workspaceId"), projectKey);
  if (whole) return whole;
  const seam = said.lastIndexOf("/");
  if (seam <= 0) return null;
  const workspace = nearest(answering(tables.workspaces, said.slice(0, seam).trim(), "workspaceId"), projectKey);
  const directory = workspace && directoryNamed(workspace, said.slice(seam + 1).trim());
  return directory ? { ...workspace, sourceId: directory.sourceId } : null;
}

/** An agent a surface knows by its identity (a task carries its actors'),
 *  where the workspace it names is one the index holds. */
function identified(tables, id, identity) {
  if (!identity?.available || !identity.workspace_id) return null;
  const workspace = tables.workspaces.find((row) => row.workspaceId === identity.workspace_id);
  return workspace ? { workspace, name: identity.name || "" } : null;
}

/** A project's own agent: it stands in no workspace, so it is reached on its
 *  project's page — the reader's project, since its id names no other. With
 *  no project to stand in, nothing can say which page that is. */
function projectAgent(tables, id, { place, identities }) {
  if (!place) return undefined;
  if (identities[id]?.available === false) return null;
  const project = tables.projects.find((row) => row.projectKey === place.projectKey);
  const name = projectAgentName(project?.name, identities[id]);
  return { deviceId: place.deviceId, projectId: place.projectId, agentId: id, name };
}

function projectAgentTarget(tables, id, here, identities) {
  const member = here && tables.projectAgents.get(JSON.stringify([here.projectKey, id]));
  if (member) return member;
  if (!String(id || "").startsWith(PROJECT_AGENT_PREFIX)) return undefined;
  const roster = here && tables.projectRosters.get(here.projectKey);
  if (roster && roster.pinned_agent_id !== id) return null;
  return projectAgent(tables, id, { place: here, identities });
}

function pointIsNewer(tables, here, number, point) {
  const listedRead = tables.taskRowReads[here.projectKey]?.[number];
  const pointRead = point?.published_result_read_order;
  return Number.isSafeInteger(listedRead) && listedRead > 0 && Number.isSafeInteger(pointRead) && pointRead > listedRead;
}

function fresherBody(left, right) {
  const leftAt = Date.parse(left.updated_at), rightAt = Date.parse(right.updated_at);
  if (!Number.isFinite(leftAt) || !Number.isFinite(rightAt) || leftAt === rightAt) return null;
  return leftAt > rightAt ? left : right;
}

function sameTaskContent(point, listed) {
  if (point?.status !== "found") return null;
  if (!listed?.id || point.task?.id !== listed.id) return null;
  return fresherBody(point.task, listed);
}

function preferredTask(tables, here, number, point, listed) {
  const content = sameTaskContent(point, listed);
  if (content) return content;
  // Unknown read clocks cannot revoke a known positive or roll its title back.
  if (listed?.id && !pointIsNewer(tables, here, number, point)) return listed;
  if (point?.status === "missing") return null;
  return point?.status === "found" ? point.task : listed;
}

function taskTarget(tables, here, number) {
  if (!Number.isSafeInteger(number) || number <= 0) return undefined;
  if (!here) return undefined;
  const point = tables.taskLookups[here.projectKey]?.[number];
  const listed = tables.tasks[here.projectKey]?.find((task) => Number(task.number) === Number(number));
  const found = preferredTask(tables, here, number, point, listed);
  return found === null ? null : taskPlace(here, found);
}

const taskPlace = (here, found) => found?.id
  ? { deviceId: here.deviceId, projectId: here.projectId, taskId: found.id, title: found.title || "" } : undefined;

// Keep the raw reference in the URL until the saved revision can settle its
// directory boundary. The page uses this same mapping when metadata arrives.
function reviewTarget(tables, here, number, revision, directoryId, path = "") {
  const task = taskTarget(tables, here, number);
  if (!task) return task;
  const review = tables.reviews[here.projectKey]?.[task.taskId];
  const fileRef = directoryId ? `${directoryId}:${path}` : path;
  const resolved = resolveReviewFileReference(review, { revision, fileRef });
  const place = resolved.pending || resolved.missing ? { fileRef }
    : { directoryId: resolved.selection.directoryId, path: resolved.selection.path };
  return { ...task, ...place };
}

/**
 * The resolver core/markdownLinks.js asks, over the tables above, for a reader
 * standing at `place` (`{ deviceId, projectId }`, or nothing).
 *
 * `identities` is what a surface knows about agents beyond the feed — a task
 * carries every actor on it, departed ones included. Current rosters name
 * agents that are still present.
 */
export function resolverFor(tables, { place = null, identities = {} } = {}) {
  const here = place?.deviceId && place?.projectId
    ? { deviceId: place.deviceId, projectId: place.projectId, projectKey: deviceKey(place.deviceId, place.projectId) }
    : null;
  const known = identities || {};
  const heldOrUnknown = (answer) => (tables.held ? answer : undefined);
  return {
    task: (number) => taskTarget(tables, here, number),
    review: (number, revision, directoryId, path) => reviewTarget(tables, here, number, revision, directoryId, path),
    workspace: (said) => heldOrUnknown(workspaceAt(tables, String(said || "").trim(), here?.projectKey)),
    project: (said) => heldOrUnknown(nearest(answering(tables.projects, String(said || "").trim(), "projectId"), here?.projectKey)),
    agent(id) {
      if (known[id]?.available === false) return heldOrUnknown(null);
      const projectTarget = projectAgentTarget(tables, id, here, known);
      if (projectTarget !== undefined || String(id || "").startsWith(PROJECT_AGENT_PREFIX)) return heldOrUnknown(projectTarget);
      const standing = tables.agents.get(id) || identified(tables, id, known[id]);
      if (!standing) return heldOrUnknown(null);
      const { workspace, name } = standing;
      return { deviceId: workspace.deviceId, projectId: workspace.projectId, workspaceId: workspace.workspaceId, agentId: id, name };
    },
  };
}
