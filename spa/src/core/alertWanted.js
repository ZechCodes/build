// The alert a press elsewhere asked to see (#425). Needs you opens the chat
// or page the alert was raised in; the panel mounted there takes the wish and
// stands on that alert.

import { esc } from "./text.js";

const wanted = new Map(); // deviceId → alert id
const listeners = new Set();

export function wantAlert(deviceId, alertId) {
  wanted.set(deviceId, alertId);
  for (const listener of [...listeners]) listener(deviceId);
}

/** The wanted alert, if `holds(id)`: whoever holds it takes the wish. */
export function takeWantedAlert(deviceId, holds) {
  const id = wanted.get(deviceId);
  if (!id || !holds(id)) return null;
  wanted.delete(deviceId);
  return id;
}

export function onAlertWanted(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** What a link to an alert carries, for the one listener below. */
export const wantedAttributes = (deviceId, alertId) =>
  ` data-wants-alert="${esc(alertId)}" data-alert-device="${esc(deviceId)}"`;

/** Take the wish off any pressed alert link, before it navigates. */
export function installAlertLinks(root = document) {
  const onClick = (event) => {
    const link = event.target.closest?.("[data-wants-alert]");
    if (link) wantAlert(link.dataset.alertDevice, link.dataset.wantsAlert);
  };
  root.addEventListener("click", onClick, true);
  return () => root.removeEventListener("click", onClick, true);
}
