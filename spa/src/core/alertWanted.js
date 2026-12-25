// The alert a press elsewhere asked to see (#425). Needs you opens the chat
// or page the alert was raised in; the panel mounted there takes the wish and
// stands on that alert.
//
// The press also asks to land on the message the alert was raised with (#538).
// A chat's address names no message, so its panel goes there; a comment's
// address does, so that wish is only for a page already standing at it. This
// wish stays until a panel has landed and outlived the press: the chat open
// now can take it and then be replaced by the one the link opens.

import { isInPlace } from "./alertTarget.js";
import { esc } from "./text.js";

const wanted = new Map(); // deviceId → alert id
const landings = new Map(); // deviceId → { target, until }
const LANDING_MS = 20_000;
const listeners = new Set();

const announce = (deviceId) => { for (const listener of [...listeners]) listener(deviceId); };

export function wantAlert(deviceId, alertId) {
  wanted.set(deviceId, alertId);
  announce(deviceId);
}

function wantLanding(deviceId, target) {
  landings.set(deviceId, { target, until: Date.now() + LANDING_MS });
  announce(deviceId);
}

/** The landing wanted in `place`, or null. The same one is the same object. */
export function wantedLanding(deviceId, place) {
  const landing = landings.get(deviceId);
  return landing && Date.now() < landing.until && isInPlace(landing.target, place) ? landing : null;
}

export function landingDone(deviceId, landing) {
  if (landings.get(deviceId) === landing) landings.delete(deviceId);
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

/** The `data-lands-on` of a link to where an alert was raised. */
export const landsOn = (deviceId, target) => (target ? JSON.stringify({ deviceId, target }) : "");

const opensElsewhere = (event) => event.ctrlKey || event.metaKey || event.shiftKey || event.altKey;

function takeLanding(link) {
  const { deviceId, target } = JSON.parse(link.dataset.landsOn);
  if (target.kind === "agent" || link.hash === location.hash) wantLanding(deviceId, target);
}

/** Take the wishes off any pressed alert link, before it navigates. */
export function installAlertLinks(root = document) {
  const onClick = (event) => {
    const link = event.target.closest?.("[data-wants-alert], [data-lands-on]");
    if (link?.dataset.wantsAlert) wantAlert(link.dataset.alertDevice, link.dataset.wantsAlert);
    if (link?.dataset.landsOn && !opensElsewhere(event)) takeLanding(link);
  };
  root.addEventListener("click", onClick, true);
  return () => root.removeEventListener("click", onClick, true);
}
