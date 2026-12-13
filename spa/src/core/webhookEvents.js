// webhooks.changed pushes, handed to the settings panels open on that device.
// An event names what changed, never its contents: listeners re-read.
const listeners = new Map();

export function onWebhooksChanged(deviceId, listener) {
  if (!listeners.has(deviceId)) listeners.set(deviceId, new Set());
  listeners.get(deviceId).add(listener);
  return () => listeners.get(deviceId)?.delete(listener);
}

export function webhooksChangedOn(deviceId, event) {
  for (const listener of [...(listeners.get(deviceId) || [])]) listener(event);
}

/** Whether an event touches the list for `projectId` (null: the whole device). */
export const touchesScope = (event, projectId) =>
  event?.truncated === true || projectId == null || event?.project_id == null || event.project_id === projectId;

export const resetWebhookEvents = () => listeners.clear();
