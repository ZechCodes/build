// The Inbox's combined filter (#1666): device, project and item type, each
// optional and all combinable. Pure; the popover and the grouping read it.

import { deviceNameOf } from "./devicePolicy.js";

/** The popover's control names and the row field each one filters. */
export const FILTER_FIELD = Object.freeze({ device: "deviceId", project: "projectKey", kind: "kind" });

export const noFilters = () => ({ deviceId: null, projectKey: null, kind: null });

export const withFilter = (filters, control, value) => ({ ...filters, [FILTER_FIELD[control]]: value || null });

export const activeFilterCount = (filters) =>
  Object.values(FILTER_FIELD).filter((field) => filters[field] != null).length;

/** The projects a chosen device offers; every project when none is chosen. */
export const projectChoices = (projects, deviceId) =>
  deviceId == null ? projects : projects.filter((project) => project.deviceId === deviceId);

/** Drops a project filter that left the list or belongs to another device. */
export function keptFilters(filters, projects) {
  const offered = projectChoices(projects, filters.deviceId).some((project) => project.key === filters.projectKey);
  return offered ? filters : { ...filters, projectKey: null };
}

/** The devices that hold a project, and the chosen one even when it holds none. */
export function deviceChoices(projects, devices, chosen = null) {
  const ids = new Set([...projects.map((project) => project.deviceId), chosen].filter(Boolean));
  return [...ids].map((id) => ({ id, name: deviceNameOf(devices, id) || id }))
    .sort((left, right) => left.name.localeCompare(right.name));
}
