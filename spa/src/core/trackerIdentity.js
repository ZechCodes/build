// A task's durable agent identities are supplied by the bridge and cached
// with the task. Only identities marked available can open a conversation.
import { esc } from "./text.js";
import { hashFromRoute } from "./router.js";
import { actorName } from "./trackerLineWords.js";
import { agentIconHtml } from "./harnessIcon.js";
import { isProjectActor, taskAvatarHtml } from "./taskAvatar.js";
import { agentFromGroups, agentModelBadgeHtml } from "./agentModelBadge.js";

const agentIdOf = (actor) => typeof actor === "string" ? actor : actor?.agent_id || "";
const projectActor = (actor, id, context) => isProjectActor(typeof actor === "string" ? { agent_id: id } : actor, context);

const projectHref = (id, context) => hashFromRoute({
  name: "project", deviceId: context.deviceId, projectId: context.projectId, agent: id || undefined,
});

const workspaceInCache = (context, workspaceId) =>
  !Array.isArray(context.workspaces) || context.workspaces.some((workspace) =>
    (workspace.workspace_id || workspace.id) === workspaceId);

const workspaceHref = (id, context) => {
  const identity = context.identities?.[id];
  const group = (context.agentGroups || []).find((one) => one.agents?.some((agent) => agent.id === id));
  const workspaceId = identity?.workspace_id || group?.workspaceId;
  if (identity && !identity.available) return "";
  if (!workspaceId) return "";
  if (!workspaceInCache(context, workspaceId)) return "";
  return hashFromRoute({ name: "workspace", deviceId: context.deviceId, projectId: context.projectId,
    workspaceId, tab: "changes", agent: id });
};

const isProjectDestination = (actor, id, context) => {
  const group = (context.agentGroups || []).find((candidate) => candidate.kind === "project");
  if (group && !group.legacy && id) return group.pinnedAgentId === id || group.agents.some((agent) => agent.id === id);
  const projectIdentity = String(id).startsWith("project-") && context.identities?.[id]?.available;
  return projectActor(actor, id, context) || projectIdentity;
};

export function actorHref(actor, context = {}) {
  if (!context.deviceId || !context.projectId || !actor) return "";
  const id = agentIdOf(actor);
  if (context.identities?.[id]?.available === false) return "";
  return isProjectDestination(actor, id, context) ? projectHref(id, context) : workspaceHref(id, context);
}

const actorMarkHtml = (actor, context, id) => {
  if (projectActor(actor, id, context)) return taskAvatarHtml({ kind: "project_agent", agent_id: id }, context);
  const provider = context.agentModels?.[id]?.provider || context.agentProviders?.[id] || context.identities?.[id]?.provider;
  return provider ? agentIconHtml({ provider, agentId: id, deviceId: context.deviceId,
    projectId: context.projectId, projectBadge: context.projectBadge }) : "";
};

function actorLinkHtml(href, label, openChat) {
  const chat = openChat ? " data-task-author-chat" : "";
  return `<a class="task-actor-link" href="${esc(href)}"${chat}>${label}</a>`;
}

/** A named actor, linked only while its destination still exists. */
export function actorIdentityHtml(actor, context = {}, { icon = false, openChat = false } = {}) {
  const name = esc(actorName(actor, context));
  const id = agentIdOf(actor);
  const artwork = icon ? actorMarkHtml(actor, context, id) : "";
  const mark = artwork ? `<span class="task-actor-icon" aria-hidden="true">${artwork}</span>` : "";
  const agent = context.agentModels?.[id] || agentFromGroups(context.agentGroups, id);
  const badge = agentModelBadgeHtml(agent);
  const label = `<span class="task-actor-identity">${mark}<span class="task-actor-name">${name}</span>${badge}</span>`;
  const href = actorHref(actor, context);
  return href ? actorLinkHtml(href, label, openChat) : label;
}
