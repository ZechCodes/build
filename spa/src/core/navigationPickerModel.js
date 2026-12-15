import { jumpProjectDestinations, switcherModel } from "./environmentSwitcherModel.js";
import { navigationPickerModel } from "./navigationModel.js";
import { destinationIdentity, lastVisitedDestinations } from "./navigationVisitModel.js";
import { projectIsArchived } from "./archivedProjectModel.js";
import { routeProjectKey } from "./deviceKey.js";
import { projectEnvironmentIdentity } from "./environmentIdentity.js";
import { byProjectName } from "./inboxProjects.js";
import { RECENT_AFTER_MS } from "./inboxOrdering.js";
export { destinationIdentity, byVisitTime } from "./navigationVisitModel.js";

export function globalNavigationPicker(catalog, options = {}) {
  const picker = previousPickerModel(catalog, options);
  return { ...picker, sections: jumpSections(catalog, options) };
}

// Keep the existing groups and visit data available while the controller transitions to sections.
function previousPickerModel(catalog, options) {
  if (Object.values(options.support || {}).some(Boolean)) return switcherModel(catalog, options);
  const { query = "" } = options;
  const visible = query.trim() ? catalog : { ...catalog, projects: catalog.projects.filter(group => !projectIsArchived(group.destination.project)) };
  const picker = navigationPickerModel(visible, { query });
  return { ...picker, lastVisited: lastVisitedDestinations(visible, options, row => visible.projects.some(group => group.key === row.projectKey)) };
}

const normalizedName = name => name.normalize().toLocaleLowerCase();

function countNames(names) {
  const counts = new Map();
  for (const name of names) {
    const key = normalizedName(name);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function projectDetails(group, identity, ambiguous) {
  const environmentName = identity?.environmentName;
  const showEnvironment = environmentName && (identity.showEnvironment || ambiguous) && environmentName !== group.name;
  return [showEnvironment ? environmentName : "", group.clash ? group.deviceName : ""].filter(Boolean);
}

function qualifyProjects(groups, options) {
  const projects = groups.map(group => group.destination.project);
  const names = countNames(groups.map(group => group.name));
  const identities = groups.map(group => {
    const environment = projectEnvironmentIdentity(group.destination.project, projects, options);
    const ambiguous = names.get(normalizedName(group.name)) > 1;
    const details = projectDetails(group, environment, ambiguous);
    return { key: group.key, name: group.name, details, badgeKey: environment?.key ?? group.key };
  });
  const label = ({ name, details }) => [name, ...details].join(" · ");
  const labels = countNames(identities.map(label));
  return new Map(identities.map(identity => [
    identity.key,
    { badgeKey: identity.badgeKey, projectContext: [
      ...identity.details, labels.get(normalizedName(label(identity))) > 1 ? identity.key : "",
    ].filter(Boolean).join(" · ") },
  ]));
}

function jumpProjects(catalog, options) {
  const qualifications = qualifyProjects(catalog.projects, options);
  const current = routeProjectKey(options.route) ?? catalog.destinations.find(row => row.current)?.projectKey;
  return jumpProjectDestinations(catalog.projects, options).map(project => ({
    ...project, ...qualifications.get(project.key), currentProject: project.key === current,
  }));
}

function jumpSections(catalog, options) {
  const projects = jumpProjects(catalog, options);
  if (String(options.query ?? "").trim()) return searchSection(catalog, projects, options);
  const available = projects.filter(project => !project.archived);
  const now = options.nowMs ?? Date.now();
  const recent = available.filter(row => row.at > 0 && now - row.at <= RECENT_AFTER_MS)
    .sort((left, right) => right.at - left.at || byProjectName(left, right)).slice(0, 5);
  const recentKeys = new Set(recent.map(row => row.key));
  const other = available.filter(row => !recentKeys.has(row.key)).sort(byProjectName);
  return [{ key: "recent", destinations: recent }, { key: "other", destinations: other }]
    .filter(section => section.destinations.length);
}

function searchSection(catalog, projects, options) {
  const { groups } = navigationPickerModel(catalog, options);
  const matching = new Map(projects.map(project => [project.key, project]));
  const results = new Map();
  for (const group of groups) {
    const project = matching.get(group.key);
    for (const row of group.destinations) {
      results.set(destinationIdentity(row), row.kind === "project" ? project : {
        ...row, badgeKey: project.badgeKey, projectName: project.name, projectContext: project.projectContext,
      });
    }
  }
  return results.size ? [{ key: "results", destinations: [...results.values()] }] : [];
}

/** Keep occurrence ordering for this query/scope. Payloads remain live; new
 * occurrences append, and vanished ones leave without moving kept rows. */
export function reconcilePickerOrder(previous, next) {
  const groupKeys = [...new Set([...previous, ...next].map((row) => row.groupKey))];
  return groupKeys.flatMap((groupKey) => reconcileGroupOrder(
    previous.filter((row) => row.groupKey === groupKey), next.filter((row) => row.groupKey === groupKey),
  ));
}

function reconcileGroupOrder(previous, next) {
  const live = new Map(next.map((row) => [row.key, row]));
  const held = new Set(previous.map((row) => row.key));
  return [...previous.map((row) => live.get(row.key)).filter(Boolean), ...next.filter((row) => !held.has(row.key))];
}
