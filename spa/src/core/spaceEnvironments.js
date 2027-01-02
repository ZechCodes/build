// Environments are device-wide. Keep empty ones available for creating a
// project, and shared ones with only this space's membership and counts.
import { allProjects, projectVisible, visibleProjects } from "./spaceView.js";

const idOf = project => project.project_id || project.id;

export function visibleEnvironments(environments, projects, deviceId) {
  const listed = projects ?? allProjects(deviceId);
  const known = new Set(listed.map(idOf));
  const shown = new Set(visibleProjects(listed, deviceId).map(idOf));
  const visible = id => known.has(id) ? shown.has(id) : projectVisible(deviceId, id);
  const members = new Map();
  for (const project of listed) {
    if (!project.environment_id) continue;
    if (!members.has(project.environment_id)) members.set(project.environment_id, []);
    members.get(project.environment_id).push(idOf(project));
  }
  return environments.flatMap(environment => {
    const ids = new Set([...(environment.project_ids || []), ...(members.get(environment.environment_id || environment.id) || [])]);
    const project_ids = [...ids].filter(visible);
    if (ids.size && !project_ids.length) return [];
    return [{ ...environment, project_ids }];
  });
}
