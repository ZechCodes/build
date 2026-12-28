// One device's alerts, in the cache (#425): whether its bridge keeps them, the
// open ones, and the answers on their way. Every surface that shows an alert
// paints from this one record through core/alertStore.js.
//
//   { supported, snoozeSupported, alerts: { [id]: alert }, revision, pending: { [id]: resolve } }
//
// The newest resolved copies stay (ENDED_ALERTS_KEPT): a list or push slower than
// one cannot open its alert again, and its message can say how it ended. `pending` is what this
// browser has asked for and not heard back on; it hides the alert at once and
// carries the operation id a retry repeats. It outlives a push that ends the
// alert: only the reply says whose answer that was.

import { mergeAlerts, isOpen, replaceOpenAlerts } from "./alertModel.js";
import { mergeCachedAtomically, readCached } from "./localCache.js";

export const alertsAddress = (deviceId) => ({ deviceId, entityId: "", kind: "alerts" });

/** What a device with nothing stored reads as. */
export const NO_ALERT_RECORD = Object.freeze({ supported: false, snoozeSupported: false, alerts: {}, revision: 0, pending: {} });

export async function readAlertRecord(deviceId) {
  const stored = (await readCached(alertsAddress(deviceId)))?.value;
  return stored ? { ...NO_ALERT_RECORD, ...stored } : NO_ALERT_RECORD;
}

const update = (deviceId, change) => mergeCachedAtomically(alertsAddress(deviceId), (held) => {
  const before = { ...NO_ALERT_RECORD, ...held };
  const next = change(before);
  return next && { ...before, ...next };
});

/** The latest greeting's word, kept for painting offline. A bridge that keeps
 *  no alerts never says that one ended, so none is held from before it. */
export function rememberAlertSupport(deviceId, capabilities, current = () => true) {
  if (!deviceId) return Promise.resolve(false);
  const supported = capabilities?.alerts?.v1 === true;
  const snoozeSupported = supported && capabilities.alerts.snooze === true;
  const forgotten = supported ? null : { alerts: {}, revision: 0 };
  return update(deviceId, (held) => {
    const stands = held.supported === supported && held.snoozeSupported === snoozeSupported
      && (supported || !Object.keys(held.alerts).length);
    return current() && !stands ? { supported, snoozeSupported, ...forgotten } : null;
  });
}

/** A push, or the alert a verb answered with. */
export const writeAlerts = (deviceId, alerts, current = () => true) => update(deviceId, (held) =>
  (current() ? { alerts: mergeAlerts(held.alerts, alerts) } : null));

/** Every open alert of the device, or of one project, read at `revision`. A
 *  read older than the last complete one changes nothing it could be wrong about. */
export const writeOpenAlerts = (deviceId, { alerts, revision, projectId = null }, current = () => true) =>
  update(deviceId, (held) => {
    if (!current() || revision < held.revision) return null;
    const outside = projectId ? (alert) => alert.place?.project_id !== projectId : undefined;
    return {
      alerts: replaceOpenAlerts(held.alerts, alerts, revision, outside),
      revision: projectId ? held.revision : revision,
    };
  });

/** Mark one alert as being resolved here. False when it is not open any more. */
export const startResolving = (deviceId, alertId, resolve) => update(deviceId, (held) =>
  (isOpen(held.alerts[alertId]) && !held.pending[alertId]
    ? { pending: { ...held.pending, [alertId]: resolve } } : null));

/** Let go of a write, unless a newer one replaced it. With `onlyIfOpen`, one
 *  whose alert has ended stays, to be asked about again. */
export const stopResolving = (deviceId, alertId, operationId, { onlyIfOpen = false } = {}) => update(deviceId, (held) => {
  if (held.pending[alertId]?.operationId !== operationId) return null;
  if (onlyIfOpen && !isOpen(held.alerts[alertId])) return null;
  const pending = { ...held.pending };
  delete pending[alertId];
  return { pending };
});
