// What the global search looks through: every agent, task, project and
// workspace this browser has cached, on every device, as one shape of row.
//
// Inbox filters have no say here, and neither has watching: an agent nobody
// watches is found like any other. A row carries the device-qualified thing it
// opens in `target`, so two devices' projects of the same name stay apart.
//
// No DOM, no app imports.

import { projectIsArchived } from "./archivedProjectModel.js";
import { navigationTime } from "./destinationRecency.js";
import { globalDestinations } from "./navigationPickerModel.js";
import { CHAT_ROW, everyAgentRow, taskConversationKey, TASK_ROW } from "./inboxConversations.js";
import { hashFromRoute } from "./router.js";
import { columnName, isFinished, taskStatus } from "./trackerModel.js";
import { inboxTaskRoute } from "./watchedTaskRows.js";

const inOrder = (...parts) => parts.filter(Boolean).join(" · ");

/** Name, context and badge of each project, by its device-qualified key. */
function projectFacts(projects) {
  return new Map(projects.map((project) => [project.key, {
    badge: { key: project.badgeKey, name: project.name },
    place: inOrder(project.name, project.projectContext),
    archived: project.archived,
  }]));
}

function agentRow(agent, facts) {
  return {
    key: agent.key,
    kind: "agent",
    name: agent.name,
    context: inOrder(facts?.place ?? agent.project, agent.detail),
    status: agent.done ? "Ended" : agent.working ? "Working" : "",
    badge: facts?.badge ?? { key: agent.projectKey, name: agent.project },
    finished: agent.done,
    at: agent.lastMessageMs ?? agent.doneAtMs ?? 0,
    hash: hashFromRoute(agent.route),
    target: { ...agent, kind: CHAT_ROW },
  };
}

const lastTaskActivity = (task) => Math.max(
  navigationTime(task.updated_at), navigationTime(task.last_comment_at), navigationTime(task.created_at),
);

function taskRow(task, { project, columns, facts, workspaces }) {
  const { deviceId, id: projectId, projectKey } = project;
  const route = inboxTaskRoute(project, task, null, workspaces);
  const row = {
    key: taskConversationKey({ projectKey, taskId: task.id }),
    kind: TASK_ROW, taskId: task.id, deviceId, projectId, projectKey, route,
  };
  return {
    key: row.key,
    kind: "task",
    number: task.number ?? null,
    name: task.title || "(untitled)",
    context: facts?.place ?? project.name ?? projectId,
    status: columnName(columns, taskStatus(task)),
    badge: facts?.badge ?? { key: projectKey, name: project.name || projectId },
    finished: isFinished(task),
    at: lastTaskActivity(task),
    hash: hashFromRoute(route),
    target: row,
  };
}

const folderCount = (count) => (count ? `+${count} ${count === 1 ? "folder" : "folders"}` : "");

const destinationRow = (destination, words) => ({
  key: `${destination.kind}:${destination.key}`,
  kind: destination.kind,
  name: destination.name,
  badge: { key: destination.badgeKey, name: destination.name },
  unreadCount: destination.unreadCount,
  current: destination.current,
  finished: destination.archived,
  at: destination.at,
  hash: destination.hash,
  target: destination,
  ...words,
});

const projectRow = (project) => destinationRow(project, {
  context: inOrder(project.projectContext, folderCount(project.addedFolders)),
  status: project.archived ? "Archived" : project.currentProject ? "Current project" : "",
});

const workspaceRow = (workspace) => destinationRow(workspace, {
  context: inOrder(workspace.projectName, workspace.projectContext),
  status: workspace.current ? "Current" : workspace.status === "ready" ? "" : workspace.statusText,
});

/** An archived project keeps only its own row, tagged. */
const inLiveProject = (facts) => (row) => !facts.get(row.projectKey)?.archived;

/**
 * `{ agents, tasks, projects, workspaces, uncachedProjects }`.
 *
 * `feed` is the account's cached feed and `catalog` its navigation catalog.
 * `taskLists` is each project's stored task list (core/navigationTaskUnread.js);
 * a project whose list was never stored counts in `uncachedProjects`, so a
 * search can say what it could not look through. `options` is what
 * `globalDestinations` takes.
 */
export function globalSearchSources({ feed, catalog, taskLists = [], options = {} }) {
  const { projects, workspaces } = globalDestinations(catalog, options);
  const facts = projectFacts(projects);
  const live = inLiveProject(facts);
  const lists = taskLists.filter(({ project }) => !projectIsArchived(project) && live(project));
  const workspacesOn = (deviceId) => (feed.workspaces || []).filter((workspace) => workspace.deviceId === deviceId);
  return {
    agents: everyAgentRow(feed).filter(live).map((agent) => agentRow(agent, facts.get(agent.projectKey))),
    tasks: lists.flatMap(({ project, tasks, columns }) => {
      const context = { project, columns, facts: facts.get(project.projectKey), workspaces: workspacesOn(project.deviceId) };
      return tasks.map((task) => taskRow(task, context));
    }),
    projects: projects.map(projectRow),
    workspaces: workspaces.filter((workspace) => !workspace.archived).map(workspaceRow),
    uncachedProjects: lists.filter((list) => !list.cached).length,
  };
}
