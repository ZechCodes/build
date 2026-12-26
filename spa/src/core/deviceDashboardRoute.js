// The links to a device's dashboard:
//
//   #/device/<id>/overview?range=<range>             — the whole machine
//   #/device/<id>/projects/<project>?day=YYYY-MM-DD  — one project on it
//
// The route names its device `id` and its project `project`, not the
// `deviceId`/`projectId` of a work route: it is a page about the machine, so
// neither the rail nor the terminals follow it.

import { appSettingsRoute } from "./appSettingsRoute.js";
import { deviceProjectsRoute, deviceSettingsPlace, deviceSettingsRoute } from "./deviceSettingsRoute.js";

export const DASHBOARD_RANGES = Object.freeze(["1h", "24h", "7d", "30d"]);

const ROUTE = "deviceDashboard";

export const isDeviceDashboard = (route) => route?.name === ROUTE;

export const deviceOverviewRoute = (id, range) => ({ name: ROUTE, id, page: "overview", ...(range ? { range } : null) });

export const deviceProjectRoute = (id, project, day) =>
  ({ name: ROUTE, id, page: "project", project, ...(day ? { day } : null) });

/** A day the calendar has; `2026-02-30` is not one. */
function isDay(text) {
  const at = /^\d{4}-\d{2}-\d{2}$/.test(text || "") ? new Date(`${text}T00:00:00Z`) : null;
  return Boolean(at) && !Number.isNaN(at.getTime()) && at.toISOString().startsWith(text);
}

const DEVICE_PAGES = {
  overview: (id) => deviceOverviewRoute(id),
  // The overview listed the projects until they moved into settings.
  projects: (id, project) => (project ? deviceProjectRoute(id, project) : deviceProjectsRoute(id)),
  // Transcription was a category of each device's until it became an app setting.
  settings: (id, category, ...place) =>
    (category === "transcription" ? appSettingsRoute(category) : deviceSettingsPlace(id, category, ...place)),
};

/** The page `#/device/<id>/<page>/…` names, the rest being that page's own.
 *  Anything that is not the dashboard is settings. */
export const devicePage = (id, page, ...place) =>
  (Object.hasOwn(DEVICE_PAGES, page) ? DEVICE_PAGES[page](id, ...place) : deviceSettingsRoute(id));

/** Where in a dashboard page the query stands, or null. */
export function dashboardPlace(route, query) {
  if (!isDeviceDashboard(route)) return null;
  const params = new URLSearchParams(query || "");
  const range = params.get("range");
  const day = params.get("day");
  if (route.page === "overview") return DASHBOARD_RANGES.includes(range) ? { range } : null;
  return isDay(day) ? { day } : null;
}

/** The path and the query pairs a dashboard route is written as. */
export function dashboardHash({ id, page, project, range, day }, hashQuery) {
  if (!id) return null;
  const device = `#/device/${encodeURIComponent(id)}`;
  return page === "project"
    ? `${device}/projects/${encodeURIComponent(project)}${hashQuery([["day", day]])}`
    : `${device}/overview${hashQuery([["range", range]])}`;
}
