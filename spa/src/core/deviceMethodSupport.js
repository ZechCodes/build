// Which methods a device's bridge serves, held in the cache so a view knows
// before the bridge answers.
//
// A bridge names every method it serves in its greeting. The greeting is
// written here; a view reads it from here, never from the live greeting.

import { createDeviceProjection } from "./deviceCacheProjection.js";
import { mergeCachedAtomically } from "./localCache.js";

const projection = createDeviceProjection("device-method-support", (value) => (Array.isArray(value?.methods) ? value : null));

export const readDeviceMethodSupport = projection.read;

/** `fn(deviceId)` once what is known of a device has moved. Answers unsubscribe. */
export const onDeviceMethodSupportChanged = projection.onChanged;

/** true or false as the last greeting said; undefined when this browser has
 *  never been greeted by the device. */
export const deviceMethodSupport = (deviceId, method) => projection.of(deviceId)?.methods.includes(method);

/** Write what a greeting's `capabilities` names, when that changes it. */
export function rememberDeviceMethodSupport(deviceId, served) {
  if (!deviceId) return Promise.resolve(false);
  const methods = Array.isArray(served) ? served.filter((method) => typeof method === "string").sort() : [];
  return mergeCachedAtomically(projection.address(deviceId), (held) =>
    (JSON.stringify(held?.methods) === JSON.stringify(methods) ? null : { methods }));
}
