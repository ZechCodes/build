// What is happening on one device, counted off the cached feed: the agents
// running, the workspaces open, and the same for each of its projects.

import { deviceView, feedHoldsDevice } from "./feedMerge.js";
import { workspaceEntries } from "./inbox.js";
import { projectNameOf } from "./inboxProjects.js";
import { freshestRosters } from "./inboxRoster.js";
import { entityIdOf } from "./entityId.js";
import { projectRosterRows } from "./projectRosterFeed.js";

const UNKNOWN = Object.freeze({ known: false, runningAgents: null, workspaces: null, projects: Object.freeze([]) });

/** An agent at work itself. One only waiting on agents it made is left out:
 *  those agents are on the device's rosters and are counted there. */
const isAtWork = (agent) => agent.state !== "ended" && Boolean(agent.working || agent.background_running);

/** The running agents of each project, by project key. An agent the board lists
 *  on several rows counts once, off its conversation's freshest roster. */
function runningByProject(view) {
  const rows = projectRosterRows({ ...view, items: [...(view.runs || []), ...(view.items || [])] });
  const rosterOf = freshestRosters(rows);
  const running = new Map();
  for (const { projectKey, ...row } of rows) {
    const agents = rosterOf(projectKey, entityIdOf(row))?.agents || [];
    const ids = running.get(projectKey) || new Set();
    for (const agent of agents.filter(isAtWork)) ids.add(agent.id);
    running.set(projectKey, ids);
  }
  return (projectKey) => running.get(projectKey)?.size || 0;
}

const total = (projects, field) => projects.reduce((sum, project) => sum + project[field], 0);

/**
 * `{ known, runningAgents, workspaces, projects: [{ id, projectKey, name,
 * runningAgents, workspaces }] }`. A device the feed has never held is not
 * known and its counts are null: that is not a device with nothing on it.
 * Finished workspaces and a project's own checkout are not workspaces here,
 * as in the inbox.
 */
export function deviceWork(feed, deviceId) {
  if (!feedHoldsDevice(feed, deviceId)) return UNKNOWN;
  const view = deviceView(feed, deviceId);
  const runningIn = runningByProject(view);
  const open = workspaceEntries(view.workspaces, view.projects, view.items);
  const projects = view.projects.map((project) => ({
    id: project.id,
    projectKey: project.projectKey,
    name: projectNameOf(project),
    runningAgents: runningIn(project.projectKey),
    workspaces: open.filter((workspace) => workspace.projectKey === project.projectKey).length,
  }));
  return { known: true, runningAgents: total(projects, "runningAgents"), workspaces: total(projects, "workspaces"), projects };
}

const counted = (count, one, many) => `${count} ${count === 1 ? one : many}`;

/** The work on a device, or on one of its projects, in words. */
export const workText = ({ runningAgents, workspaces }) =>
  `${counted(runningAgents, "agent", "agents")} running · ${counted(workspaces, "workspace", "workspaces")}`;
