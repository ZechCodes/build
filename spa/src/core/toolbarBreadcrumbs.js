// Ancestry comes only from the URL. Cache metadata supplies labels, never a
// different host because a task's assignee or workspace ownership changed.
import { isProjectSettings } from "./projectSettingsRoute.js";
import { hashFromRoute } from "./router.js";

const link = (label, route, current = false, hash = null) => ({
  label, route, current, hash: hash ?? hashFromRoute(route),
});

function tasksParent(route) {
  if (route.name === "workspace") return { ...route, taskId: undefined };
  return { name: "project", deviceId: route.deviceId, projectId: route.projectId, tab: "tasks" };
}

function currentLeaf(route, label, task, hash) {
  if (route.taskId) return link(task?.number ? `#${task.number}` : route.taskId, route, true, hash);
  return ["branch", "task"].includes(route.name) ? link(label, route, true, hash) : null;
}

const isTaskPage = (route) => route.name === "trackerTask" || (route.name === "workspace" && route.tab === "tasks" && !!route.taskId);
const projectLink = (route, name, hash) => route.name === "project" && !isProjectSettings(route) ? link(name, route, true, hash)
  : link(name, { name: "project", deviceId: route.deviceId, projectId: route.projectId });

/** The workspace itself: where you stand, or the way back from one of its tasks. */
function workspaceLink(route, label, taskPage, hash) {
  if (!taskPage) return link(label, route, true, hash);
  const { name, deviceId, projectId, workspaceId } = route;
  return link(label, { name, deviceId, projectId, workspaceId });
}

export function toolbarBreadcrumbs({ route = {}, currentHash = null, project = "", label = "", task = null } = {}) {
  const taskPage = isTaskPage(route);
  return {
    project: projectLink(route, project, currentHash),
    workspace: route.name === "workspace" ? workspaceLink(route, label, taskPage, currentHash) : null,
    tasks: taskPage ? link("Tasks", tasksParent(route)) : null,
    leaf: currentLeaf(route, label, task, currentHash),
  };
}
