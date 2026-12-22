// When a cached project or workspace was last used, and what else a list of
// destinations says about it. No DOM, no app imports.
import { environmentKeyOf, environmentNavigationSupported } from "./environmentIdentity.js";
import { deviceKey } from "./deviceKey.js";
import { destinationIdentity } from "./navigationVisitModel.js";
import { projectIsArchived } from "./archivedProjectModel.js";

export const navigationTime = (value) => {
  if (Number.isFinite(value)) return value;
  return Date.parse(value || "") || 0;
};
const rowTime = (row) => Math.max(navigationTime(row.last_activity_ms), navigationTime(row.created_at));
const visitTime = (row, visits) => visits.get(destinationIdentity(row)) ?? 0;

function indexVisitTimes(visits = []) {
  const times = new Map();
  for (const visit of visits) {
    times.set(destinationIdentity(visit), Math.max(visitTime(visit, times), navigationTime(visit.at)));
  }
  return times;
}

function addedFolderCount(project, environments = []) {
  // M1 assumes the cache is current: an undetectably older environment can count a new inherited source until the next refresh.
  if (Array.isArray(project.added_sources)) return project.added_sources.length;
  if (typeof project.diverged !== "boolean" || !Array.isArray(project.sources)) return null;
  const key = deviceKey(project.deviceId, project.environment_id);
  const environment = environments.find(row => environmentKeyOf(row) === key);
  if (!Array.isArray(environment?.sources)) return null;
  const projectIds = new Set(project.sources.map(source => source.id));
  if (!environment.sources.every(source => projectIds.has(source.id))) return null;
  const inherited = new Set(environment.sources.map(source => source.id));
  return project.diverged ? project.sources.filter(source => !inherited.has(source.id)).length : 0;
}

function datedGroup(group, visits, options) {
  const project = group.destination.project;
  // Older devices send no activity, so there local visits are the whole signal.
  const hasActivity = environmentNavigationSupported(options, group.deviceId);
  const usedAt = (destination, row) => Math.max(hasActivity ? rowTime(row) : 0, visitTime(destination, visits));
  const workspaces = group.workspaces.map((row) => ({ ...row, at: usedAt(row, row.workspace) }));
  return {
    key: group.key,
    workspaces,
    project: {
      ...group.destination,
      unreadCount: group.unreadCount,
      at: Math.max(usedAt(group.destination, project), ...workspaces.map((row) => row.at)),
      addedFolders: hasActivity ? addedFolderCount(project, options.environments) : null,
      archived: Boolean(project.archived) || projectIsArchived(project),
      deviceName: group.deviceName,
    },
  };
}

/** Each catalog project with its workspaces, dated by activity and visits. A
 *  project is as recent as the latest thing in it. */
export function datedDestinations(groups, options = {}) {
  const visits = indexVisitTimes(options.visits);
  return groups.map((group) => datedGroup(group, visits, options));
}
