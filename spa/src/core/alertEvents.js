// alerts.changed pushes, handed to core/alertSync.js, which writes the cache.
const listeners = new Set();

export function onAlertsChangedPush(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function alertsChangedOn(deviceId, event) {
  for (const listener of [...listeners]) listener(deviceId, event);
}
