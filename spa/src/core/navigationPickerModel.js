import { datedDestinations } from "./destinationRecency.js";
import { routeProjectKey } from "./deviceKey.js";
import { projectEnvironmentIdentity } from "./environmentIdentity.js";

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

/**
 * Every cached project and workspace, on every device, as somewhere to go.
 *
 * `projectContext` is what tells a project apart from another of the same
 * name: its environment, its device, or its key when neither does. `options`
 * is `{ route, devices, visits, environments, support }`.
 */
export function globalDestinations(catalog, options = {}) {
  const qualifications = qualifyProjects(catalog.projects, options);
  const current = routeProjectKey(options.route) ?? catalog.destinations.find(row => row.current)?.projectKey;
  const groups = datedDestinations(catalog.projects, options).map(({ key, project, workspaces }) => {
    const { badgeKey, projectContext } = qualifications.get(key);
    return {
      project: { ...project, badgeKey, projectContext, currentProject: key === current },
      workspaces: workspaces.map(row => ({
        ...row, badgeKey, projectContext, projectName: project.name, archived: project.archived,
      })),
    };
  });
  return { projects: groups.map(group => group.project), workspaces: groups.flatMap(group => group.workspaces) };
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
