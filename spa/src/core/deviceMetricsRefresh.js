// Asks devices for a new `device.metrics` reading while something that shows
// them is open. It only writes the cache; whoever is open repaints from there.
//
// Every device is asked on its own, so a slow one delays nobody. A device that
// cannot answer, or whose bridge does not serve the method, is left alone and
// keeps the reading it has. So does one whose request fails.

import { canAnswer, deviceContextIdentity, knownDeviceContext } from "./deviceContexts.js";
import { writeDeviceMetrics } from "./deviceMetrics.js";
import { readDeviceMethodSupport } from "./deviceMethodSupport.js";

export const REFRESH_EVERY_MS = 5000;
const METHOD = "device.metrics";

const inFlight = new Map(); // deviceId → its one open request

/** Every part of a reading says this machine will never have it. */
const neverMeasured = (reading) =>
  [reading?.cpu, reading?.memory, reading?.disks].every((part) => part?.unavailable === "unsupported");

async function ask(deviceId) {
  const context = knownDeviceContext(deviceId);
  if (!context || !canAnswer(context)) return;
  const support = await readDeviceMethodSupport(deviceId);
  if (!support?.methods.includes(METHOD)) return;
  const asked = deviceContextIdentity(deviceId);
  const reading = await context.rpc(METHOD, {});
  // A device retired, or an account changed, while it was answering: the
  // answer belongs to neither.
  if (deviceContextIdentity(deviceId) !== asked || !context.active()) return;
  await writeDeviceMetrics(deviceId, reading);
  return reading;
}

/** Ask one device for a reading; callers share a request already open. Answers
 *  the reading that was written, or undefined. */
export function refreshDeviceMetrics(deviceId) {
  if (!inFlight.has(deviceId)) {
    const request = ask(deviceId).catch(() => {}).finally(() => inFlight.delete(deviceId));
    inFlight.set(deviceId, request);
  }
  return inFlight.get(deviceId);
}

/** Ask every device `deviceIds()` names, now and every few seconds, until the
 *  returned function is called. A hidden page asks nothing, and asks at once
 *  when it is shown again. A machine that can never be measured is asked once. */
export function keepDeviceMetricsFresh(deviceIds) {
  const settled = new Set();
  const askOne = async (deviceId) => {
    if (neverMeasured(await refreshDeviceMetrics(deviceId))) settled.add(deviceId);
  };
  const refresh = () => {
    if (document.visibilityState === "hidden") return;
    for (const deviceId of deviceIds()) if (!settled.has(deviceId)) void askOne(deviceId);
  };
  refresh();
  const timer = setInterval(refresh, REFRESH_EVERY_MS);
  document.addEventListener("visibilitychange", refresh);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", refresh);
  };
}
