// What the global search looks through: every agent, task, project and
// workspace this browser has cached, on every device, as one shape of row.
//
// Inbox filters have no say here, and neither has watching: an agent nobody
// watches is found like any other. A row carries the device-qualified thing it
// opens in `target`, so two devices' projects of the same name stay apart.
// `project` is the project a row is in, which `device` follows when the account
// has several; a project's own row has no `project`, so its device follows its
// name. `context` is whatever else there is to say.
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

/** Name, context, device and badge of each project, by its device-qualified key. */
function projectFacts(projects) {
  return new Map(projects.map((project) => [project.key, {
    badge: { key: project.badgeKey, name: project.name },
    project: inOrder(project.name, project.projectContext),
    device: project.shownDevice,
    archived: project.archived,
  }]));
}

/** Where a row is. A project the list does not hold yet is only its name. */
const placeOf = (facts, { key, name }) => ({
  project: facts?.project ?? name, device: facts?.device ?? "", badge: facts?.badge ?? { key, name },
});

function agentRow(agent, facts) {
  return {
    key: agent.key,
    kind: "agent",
    name: agent.name,
    ...placeOf(facts, { key: agent.projectKey, name: agent.project }),
    context: agent.detail || "",
    status: agent.done ? "Ended" : agent.working ? "Working" : "",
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
    ...placeOf(facts, { key: projectKey, name: project.name || projectId }),
    context: "",
    status: columnName(columns, taskStatus(task)),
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
  device: destination.shownDevice,
  target: destination,
  ...words,
});

const projectRow = (project) => destinationRow(project, {
  context: inOrder(project.projectContext, folderCount(project.addedFolders)),
  status: project.archived ? "Archived" : project.currentProject ? "Current project" : "",
});

const workspaceRow = (workspace) => destinationRow(workspace, {
  project: inOrder(workspace.projectName, workspace.projectContext),
  context: "",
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
