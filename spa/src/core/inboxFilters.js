// The Inbox's combined filter (#1666, #234): devices, projects and item types.
// Each filter is the list of values it accepts, and an empty list accepts
// everything. Pure; the filter panel and the grouping read it.

import { deviceNameOf } from "./devicePolicy.js";

/** The panel's control names and the list each one fills. */
const FILTER_LIST = Object.freeze({ device: "deviceIds", project: "projectKeys", kind: "kinds" });
const LISTS = Object.freeze(Object.values(FILTER_LIST));

export const noFilters = () => ({ deviceIds: [], projectKeys: [], kinds: [] });

export const withFilter = (filters, control, chosen) => ({ ...filters, [FILTER_LIST[control]]: [...chosen] });

/** Whether a filter lets a value through. */
export const accepts = (chosen, value) => !chosen?.length || chosen.includes(value);

/** The one value a filter names. Several name none, so anything that needs a
 *  single target, such as a new conversation's device, asks for itself. */
export const onlyChosen = (chosen) => (chosen?.length === 1 ? chosen[0] : null);

export const activeFilterCount = (filters) => LISTS.filter((list) => filters[list].length > 0).length;

const sameChoices = (left, right) => left.length === right.length && left.every((value) => right.includes(value));

export const sameFilters = (left, right) => LISTS.every((list) => sameChoices(left[list], right[list]));

/** The projects the chosen devices offer; every project when none is chosen. */
export const projectChoices = (projects, deviceIds) => projects.filter((project) => accepts(deviceIds, project.deviceId));

/** Drops the project choices that left the list or belong to another device. */
export function keptFilters(filters, projects) {
  const offered = new Set(projectChoices(projects, filters.deviceIds).map((project) => project.key));
  const projectKeys = filters.projectKeys.filter((key) => offered.has(key));
  return projectKeys.length === filters.projectKeys.length ? filters : { ...filters, projectKeys };
}

/** The devices that hold a project, and the chosen ones even when they hold none. */
export function deviceChoices(projects, devices, chosen = []) {
  const ids = new Set([...projects.map((project) => project.deviceId), ...chosen].filter(Boolean));
  return [...ids].map((id) => ({ id, name: deviceNameOf(devices, id) || id }))
    .sort((left, right) => left.name.localeCompare(right.name));
}
