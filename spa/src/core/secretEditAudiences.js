import { visibleProjects } from "./spaceView.js";
import { projectAgentName } from "./agentName.js";
import { projectPin } from "./projectPin.js";
import { projectIsArchived } from "./archivedProjectModel.js";
import { readCachedMany, subscribeCache } from "./localCache.js";
import { readProjectAgents } from "./projectAgentsCache.js";
import { editSelectorOf } from "./secretEditMetadata.js";

const projectIdOf = project => project.project_id || project.id;
const ownerOf = row => row.entity_id || row.run_id;
const nameOf = row => row.name || row.display_name || projectIdOf(row);
const conversationOf = agent => agent.conversation_id || agent.id;
const address = (deviceId, kind, entityId = "", sub) => ({ deviceId, kind, entityId, sub });

function scopedProjects(source, projects, project) {
  if (source.kind === "environment") return projects.filter(row => row.environment_id === source.environment_id);
  const listed = projects.find(row => projectIdOf(row) === source.project_id);
  const current = project?.();
  return current || listed ? [{ ...listed, ...current }] : [];
}

function audience(scope, id, name) {
  const key = scope === "project" ? "project_id" : "environment_id";
  return id && { label: `${scope === "project" ? "Project" : "Environment"} · ${name || id}`, grant: { scope, [key]: id } };
}

function agentChoices(project, ownerId, agents) {
  const active = agents.filter(agent => agent.id && agent.state !== "ended");
  return active.map(agent => ({
    agent, ownerId, project,
    canonical: active.find(candidate => candidate.id === conversationOf(agent)),
  }));
}

async function projectAgentChoices(deviceId, project, workspaces) {
  const ownerId = ownerOf(project);
  const children = workspaces.filter(row => row.project_id === projectIdOf(project) && ownerOf(row));
  const [roster, cached] = await Promise.all([
    readProjectAgents(deviceId, ownerId), readCachedMany(children.map(row => address(deviceId, "row", ownerOf(row)))),
  ]);
  const agents = roster?.agents || project.agents || [];
  const pin = projectPin(agents, roster?.pinned_agent_id);
  const projectAgents = agentChoices(project, ownerId, agents).map(choice => choice.agent === pin
    ? { ...choice, label: projectAgentName(project.name, pin) } : choice);
  return projectAgents.concat(children.flatMap((row, index) =>
    agentChoices(project, ownerOf(row), cached[index]?.value?.agents || row.agents || [])));
}

function currentGeneration(saved = {}, canonical = {}) {
  const generation = saved.thread_id || canonical.thread_id;
  if (saved.retired_thread_ids?.includes(generation)) return null;
  if (canonical.thread_id && canonical.thread_id !== generation) return null;
  return generation;
}

function agentAudience({ agent, ownerId, project, canonical, label }, saved) {
  const generation = currentGeneration(saved, canonical);
  const grant = editSelectorOf({ scope: "agent", project_id: projectIdOf(project), owner_id: ownerId,
    agent_id: agent.id, conversation_id: conversationOf(agent), generation });
  return grant && { grant, label: `Agent · ${label || agent.name || agent.id} (${nameOf(project)})` };
}

function environmentAudience(row, project, environments, environmentName) {
  const environmentId = row.source.environment_id || project?.environment_id;
  const environment = environments.find(candidate => candidate.environment_id === environmentId);
  const label = environment?.name || environmentName?.() || project?.environment_name;
  return audience("environment", environmentId, label);
}

async function readAudiences(deviceId, row, project, environmentName) {
  const addresses = ["projects", "workspaces", "environments"].map(kind => address(deviceId, kind));
  const [projects = [], workspaces = [], environments = []] = (await readCachedMany(addresses)).map(record => record?.value);
  const candidates = visibleProjects(scopedProjects(row.source, projects, project), deviceId);
  const active = candidates.filter(candidate => !projectIsArchived(candidate));
  const grouped = await Promise.all(active.map(candidate => projectAgentChoices(deviceId, candidate, workspaces)));
  const agents = grouped.flat();
  const threads = await readCachedMany(agents.map(({ agent, ownerId }) => address(deviceId, "thread", ownerId, conversationOf(agent))));
  const scopes = [environmentAudience(row, candidates[0], environments, environmentName),
    ...active.map(candidate => audience("project", projectIdOf(candidate), nameOf(candidate)))];
  return [...scopes, ...agents.map((agent, index) => agentAudience(agent, threads[index]?.value))].filter(Boolean);
}

/** Read current labels and canonical recipient tuples from the local replica. */
export function watchSecretEditAudiences(deviceId, row, options, publish) {
  let revision = 0;
  const refresh = () => {
    const request = ++revision;
    void readAudiences(deviceId, row, options.project, options.environmentName).then(audiences => {
      if (request === revision) publish(audiences);
    }).catch(() => {});
  };
  const stop = subscribeCache({ deviceId }, ({ kind }) => {
    if (!kind || ["projects", "project-settings", "workspaces", "row", "project-agents", "thread", "environments"].includes(kind)) refresh();
  });
  refresh();
  return () => { revision += 1; stop(); };
}
