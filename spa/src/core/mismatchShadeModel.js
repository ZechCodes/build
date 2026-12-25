// When the open chat is not of the open page, and what to offer about it (#470).
//
// What belongs with what:
//   - a project agent, with its project's pages and every workspace in it;
//   - a workspace agent, with its own workspace and its own project's pages;
//   - a task, with its project's pages and the workspace of the agent it is
//     assigned to.
// Whatever the cached records do not say yet counts as belonging: greying a
// side is a claim, and is never made on a guess.
//
// No DOM, no app imports.

import { routeProjectKey, routeWorkspaceKey, workspaceKey } from "./deviceKey.js";
import { CHAT_SIDE, PAGE_SIDE } from "./focusedSide.js";
import { chatRowKey } from "./inboxConversations.js";
import { projectNameOf } from "./inboxProjects.js";
import { navigationDestinationOf } from "./navigationRoutes.js";
import { projectRoute, workspaceRoute } from "./projectModel.js";
import { assignedTo, byRecency, isFinished } from "./trackerAgentTasks.js";
import { columnName, taskStatus } from "./trackerModel.js";
import { workspaceDisplayName } from "./workspaceModel.js";

export const TASK_CHOICE = "task";
export const TASKS_CHOICE = "tasks";
export const PROJECT_CHOICE = "project";
export const WORKSPACE_CHOICE = "workspace";
export const AGENT_CHOICE = "agent";
export const PICK_CHOICE = "pick";

const projectAt = (feed, projectKey) => (feed.projects || []).find((row) => row.projectKey === projectKey);
const workspaceAt = (feed, key) => key
  && (feed.workspaces || []).find((row) => workspaceKey(row.deviceId, row.id) === key);

const PLACE_NAME = {
  project: ({ key }, feed) => {
    const project = projectAt(feed, key);
    return project && projectNameOf(project);
  },
  workspace: ({ key }, feed) => {
    const workspace = workspaceAt(feed, key);
    return workspace && workspaceDisplayName(workspace);
  },
};

/** The project or workspace a route stands in, by name, or null for a page of
 *  neither and for one the cached records do not name yet. */
export function placeOf(route, feed) {
  const destination = navigationDestinationOf(route);
  const name = destination && PLACE_NAME[destination.kind](destination, feed);
  return name ? { ...destination, name } : null;
}

const agentWorkspaceKey = (row) => (row.workspaceId ? workspaceKey(row.deviceId, row.workspaceId) : null);

/** `local` is a chat the panel keeps to itself: the page's address never names it. */
export const agentChat = (row, { local = false } = {}) => ({
  name: row.name, projectKey: row.projectKey, workspaceKey: agentWorkspaceKey(row),
  ofWholeProject: !row.workspaceId, isProjectAgent: Boolean(row.pinned && !row.workspaceId), agentId: row.agentId, ownRoute: local ? null : row.route,
});

/** A chat no cached roster lists, such as a new agent's composer. */
export function routeChat(route) {
  const key = routeWorkspaceKey(route);
  return { name: "the open chat", projectKey: routeProjectKey(route), workspaceKey: key, ofWholeProject: !key, agentId: null, ownRoute: null };
}

/** The workspace of the agent a task is assigned to: null where no workspace
 *  agent holds it, undefined where the records do not say. */
function taskWorkspaceKey(task, projectKey, rows) {
  if (!task) return undefined;
  if (task.assignee?.kind !== "agent") return null;
  const key = chatRowKey(projectKey, task.assignee.agent_id);
  const assignee = rows.find((row) => row.key === key);
  return assignee && agentWorkspaceKey(assignee);
}

const taskName = (task) => [task.number ? `#${task.number}` : "", task.title || "Untitled task"].filter(Boolean).join(" ");

/** An open task's discussion. `record` is its project's cached task list, or null. */
export function taskChat(row, record, rows) {
  const task = (record?.tasks || []).find((candidate) => candidate.id === row.taskId);
  return {
    name: task ? taskName(task) : "the open task",
    projectKey: row.projectKey, workspaceKey: taskWorkspaceKey(task, row.projectKey, rows),
    ofWholeProject: false, agentId: null, ownRoute: null, task: task || { id: row.taskId, title: "This task" },
  };
}

/** Whether a chat belongs with a page. */
export function belongs(chat, place) {
  if (chat.projectKey !== place.projectKey) return false;
  if (place.kind === "project" || chat.ofWholeProject || chat.workspaceKey === undefined) return true;
  return chat.workspaceKey === place.key;
}

// ---- over the page: what the chat belongs to ----

const inProgressFirst = (left, right) =>
  Number(right.status === "in_progress") - Number(left.status === "in_progress") || byRecency(left, right);

/** Whether the chat's agent holds a task. The project's own agent is also
 *  assigned work by its role, which names no agent. */
const holds = (chat, task) => assignedTo(task, chat.agentId)
  || (Boolean(chat.isProjectAgent) && task.assignee?.kind === "project_agent");

const taskRoute = (project, task) =>
  ({ name: "trackerTask", deviceId: project.deviceId, projectId: project.id, taskId: task.id });

/** The unfinished tasks of the chat's agent, to pick one from. */
function tasksChoice(chat, record, project) {
  const tasks = (record?.tasks || []).filter((task) => holds(chat, task) && !isFinished(task)).sort(inProgressFirst);
  return tasks.length > 0 && {
    act: TASKS_CHOICE, kind: "Task", name: "",
    tasks: tasks.map((task) => ({
      id: task.id, name: taskName(task), status: columnName(record.columns, taskStatus(task)), route: taskRoute(project, task),
    })),
  };
}

/** An open task's discussion is about that task; an agent's chat, about any it holds. */
function taskChoice({ chat, record, feed }) {
  const project = projectAt(feed, chat.projectKey);
  if (!project) return null;
  if (!chat.task) return tasksChoice(chat, record, project);
  return { act: TASK_CHOICE, kind: "Task", name: taskName(chat.task), route: taskRoute(project, chat.task) };
}

function projectChoice({ chat, feed }) {
  const project = projectAt(feed, chat.projectKey);
  return project && {
    act: PROJECT_CHOICE, kind: "Project", name: projectNameOf(project),
    route: (chat.ofWholeProject && chat.ownRoute) || projectRoute(project),
  };
}

function workspaceChoice({ chat, feed }) {
  const workspace = workspaceAt(feed, chat.workspaceKey);
  return workspace && {
    act: WORKSPACE_CHOICE, kind: "Workspace", name: workspaceDisplayName(workspace),
    route: chat.ownRoute || workspaceRoute(workspace),
  };
}

// ---- over the chat: chats of the open page ----

const agentChoice = (kind, row) => row && { act: AGENT_CHOICE, kind, name: row.name, isProjectAgent: Boolean(row.isProjectAgent), row };

/** The project's own agent. A roster from before pins names it by being alone. */
function projectAgentChoice({ place, rows }) {
  const agents = rows.filter((row) => row.projectKey === place.projectKey && !row.workspaceId);
  return agentChoice("Project agent", agents.find((row) => row.pinned) || (agents.length === 1 ? agents[0] : null));
}

const liveThenRecent = (left, right) =>
  Number(Boolean(left.done)) - Number(Boolean(right.done)) || (right.lastMessageMs || 0) - (left.lastMessageMs || 0);

function workspaceAgentChoice({ place, rows }) {
  if (place.kind !== "workspace") return null;
  return agentChoice("Workspace agent", rows.filter((row) => agentWorkspaceKey(row) === place.key).sort(liveThenRecent)[0]);
}

const pickChoice = () => ({ act: PICK_CHOICE, kind: "Agent", name: "" });

const HEADING = "Jump To";

const SHADES = {
  [CHAT_SIDE]: {
    covers: PAGE_SIDE,
    names: ({ place }) => place.name, choices: [projectChoice, workspaceChoice, taskChoice],
  },
  [PAGE_SIDE]: {
    covers: CHAT_SIDE,
    names: ({ chat }) => chat.name, choices: [projectAgentChoice, workspaceAgentChoice, pickChoice],
  },
};

/** The shade over the side the reader is not on, or null when nothing is greyed. */
export function shadeModel({ place, chat, side, feed, rows, record }) {
  if (!place || !chat || belongs(chat, place)) return null;
  const { covers, names, choices } = SHADES[side];
  const facts = { place, chat, feed, rows, record };
  return {
    covers, heading: HEADING, note: `Move back to ${names(facts)}`,
    choices: choices.map((choice) => choice(facts)).filter(Boolean),
  };
}
