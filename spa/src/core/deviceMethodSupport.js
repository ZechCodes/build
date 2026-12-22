// Which of the dashboard's reads a device's bridge serves, held in the cache so
// a view knows before the bridge answers.
//
// A bridge names every method it serves in its greeting. The greeting is
// written here; a view reads it from here, never from the live greeting.

import { createDeviceProjection } from "./deviceCacheProjection.js";
import { mergeCachedAtomically } from "./localCache.js";

const DASHBOARD_METHODS = Object.freeze([
  "device.metrics",
  "device.metrics_history",
  "project.activity",
  "project.activity_commits",
  "project.disk",
  "project.measure_disk",
]);

const projection = createDeviceProjection("device-method-support", (value) => (Array.isArray(value?.methods) ? value : null));

export const readDeviceMethodSupport = projection.read;

/** `fn(deviceId)` once what is known of a device has moved. Answers unsubscribe. */
export const onDeviceMethodSupportChanged = projection.onChanged;

/** true or false as the last greeting said; undefined when this browser has
 *  never been greeted by the device. */
export function deviceMethodSupport(deviceId, method) {
  if (!DASHBOARD_METHODS.includes(method)) throw new Error(`${method} is not a dashboard method`);
  return projection.of(deviceId)?.methods.includes(method);
}

/** Write what a greeting's `capabilities` names, when that changes it. */
export function rememberDeviceMethodSupport(deviceId, served) {
  if (!deviceId) return Promise.resolve(false);
  const methods = DASHBOARD_METHODS.filter((method) => Array.isArray(served) && served.includes(method));
  return mergeCachedAtomically(projection.address(deviceId), (held) =>
    (JSON.stringify(held?.methods) === JSON.stringify(methods) ? null : { methods }));
}
