import { entityIdOf } from "./entityId.js";
import { stampProject, stampRow } from "./feedMerge.js";
import { mergeCachedTogether } from "./localCache.js";
import { projectAgentsAddress, validProjectRoster } from "./projectAgentsCache.js";
import { projectRoute } from "./projectModel.js";
import { projectPin } from "./projectPin.js";
import { upsertSessionRow } from "./sessionListCache.js";

const projectIdOf = project => project?.project_id || project?.id;
const ownerOf = project => project?.entity_id || project?.run_id;
const belongsTo = (project, conversation) => validProjectRoster(conversation, conversation?.entity_id)
  && Boolean(conversation.project_id) && projectIdOf(project) === conversation.project_id;

export function createdProjectRoute(deviceId, project, conversation) {
  const route = projectRoute({ ...project, deviceId });
  if (!belongsTo(project, conversation)) return route;
  const pin = projectPin(conversation.agents, conversation.pinned_agent_id);
  return pin?.conversation_id ? { ...route, agent: pin.id } : route;
}

/** Publish the project and its silent coordinator together. A replay can fill
 * a missing binding without replacing the project or roster the cache has read. */
export function cacheCreatedProjectConversation(deviceId, project, conversation) {
  const projectId = projectIdOf(project);
  if (!deviceId || !projectId) return;
  const projectsAddress = { deviceId, entityId: "", kind: "projects" };
  if (!belongsTo(project, conversation)) return upsertSessionRow(projectsAddress, "projects", stampProject(project, deviceId));
  const entityId = conversation.entity_id;
  const addresses = [
    projectsAddress, { deviceId, entityId, kind: "row" },
    projectAgentsAddress(deviceId, entityId), { deviceId, entityId: "", kind: "feed" },
  ];
  return mergeCachedTogether(addresses, ([projects = [], row, roster, feed]) => {
    const existing = projects.find(candidate => projectIdOf(candidate) === projectId);
    const owner = ownerOf(existing);
    if (owner && owner !== entityId) return;
    const knownRow = row || listedOwner(feed, entityId);
    return [
      owner ? null : withProjectBinding(projects, existing, project, deviceId, entityId),
      knownRow ? null : projectOwnerRow(conversation, deviceId),
      roster || knownRow ? null : conversation,
    ];
  });
}

const listedOwner = (feed, entityId) => [...(feed?.items || []), ...(feed?.runs || [])]
  .find(candidate => entityIdOf(candidate) === entityId);

function projectOwnerRow(conversation, deviceId) {
  const agents = conversation.agents.filter(agent => agent.id === conversation.pinned_agent_id);
  return stampRow({ ...conversation, kind: "project", agents }, deviceId);
}

function withProjectBinding(projects, existing, created, deviceId, entityId) {
  const project = stampProject({ ...created, ...existing, project_id: projectIdOf(created), entity_id: entityId, run_id: entityId }, deviceId);
  return existing ? projects.map(candidate => candidate === existing ? project : candidate) : [...projects, project];
}
