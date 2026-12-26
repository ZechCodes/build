// The links to one device's settings: `#/device/<id>/settings` and one per
// category. The bare link is the category index on a phone and the first
// category on a desktop.
//
// The Projects category also opens one of the device's projects inside it:
// `#/device/<id>/settings/projects/<project>[/<page>]`. The project alone is
// its General page, so that page has one link and not two.
import { PROJECT_SETTINGS_SECTIONS, projectSettingsSection } from "./projectSettingsRoute.js";

export const DEVICE_SETTINGS_CATEGORIES = new Map([
  ["general", "General"],
  ["projects", "Projects"],
  ["connection", "Connection"],
  ["agents", "Agents"],
  ["project-agent", "Project agent"],
  ["models", "Models & roles"],
  ["compaction", "Compaction"],
  ["isolation", "Work isolation"],
  ["tasks", "Tasks"],
  ["workspaces", "Workspaces"],
  ["transcription", "Transcription"],
  ["webhooks", "Webhooks"],
  ["updates", "Updates"],
  ["remove", "Remove device"],
]);

const FIRST_CATEGORY = "general";
const PROJECTS_CATEGORY = "projects";
const [FIRST_PAGE] = PROJECT_SETTINGS_SECTIONS.keys();

export const deviceSettingsSection = (section) => DEVICE_SETTINGS_CATEGORIES.has(section) ? section : FIRST_CATEGORY;
export const deviceSettingsRoute = (id, section) => ({ name: "device", id, ...(section ? { section } : null) });
export const isDeviceSettings = (route) => route?.name === "device";
export const deviceSettingsCategory = (route) => deviceSettingsSection(route.section);
export const isDeviceSettingsIndex = (route) => isDeviceSettings(route) && !route.section;
export const sameDeviceSettings = (a, b) => isDeviceSettings(a) && isDeviceSettings(b) && a.id === b.id;

export const deviceProjectsRoute = (id) => deviceSettingsRoute(id, PROJECTS_CATEGORY);
export const isDeviceProjectList = (route) => isDeviceSettings(route) && route.section === PROJECTS_CATEGORY && !route.project;

/** One page of a project's settings, inside its device's. */
export function deviceProjectSettingsRoute(id, project, page) {
  const named = projectSettingsSection(page);
  return { ...deviceProjectsRoute(id), project, ...(named === FIRST_PAGE ? null : { page: named }) };
}

/** The settings `#/device/<id>/settings/<category>/<project>/<page>` names. */
export function deviceSettingsPlace(id, category, project, page) {
  const section = category && deviceSettingsSection(category);
  return section === PROJECTS_CATEGORY && project
    ? deviceProjectSettingsRoute(id, project, page)
    : deviceSettingsRoute(id, section);
}

/** The project standing open in a device's settings and the page of it, or null. */
export const openDeviceProject = (route) => isDeviceSettings(route) && route.project
  ? { projectId: route.project, page: projectSettingsSection(route.page) }
  : null;

export const sameDeviceProject = (a, b) => sameDeviceSettings(a, b) && Boolean(a.project) && a.project === b.project;

/** How far into the settings a route is: the index, a category, a project, one
 *  of its pages. */
export const deviceSettingsDepth = ({ section, project, page }) => [section, project, page].filter(Boolean).length;

export const deviceSettingsHash = ({ id, section, project, page }) =>
  id ? ["#/device", ...[id, "settings", section, project, page].filter(Boolean).map(encodeURIComponent)].join("/") : null;
