// The alert a press elsewhere asked to see (#425). Needs you opens the chat
// or page the alert was raised in; the panel mounted there takes the wish and
// stands on that alert.
//
// The press also asks to land on the message the alert was raised with (#538).
// A chat opens the message itself, including a comment in a sub-task chat.
// A task page has a comment address and needs a jump only at that address. This
// wish stays until a panel has landed and outlived the press: the chat open
// now can take it and then be replaced by the one the link opens.

import { isInPlace } from "./alertTarget.js";
import { esc } from "./text.js";

const wanted = new Map(); // deviceId → { alertId, commentId, chat }
const landings = new Map(); // deviceId → { target, chat, until }
const LANDING_MS = 20_000;
const listeners = new Set();

const announce = (deviceId) => { for (const listener of [...listeners]) listener(deviceId); };

export function wantAlert(deviceId, alertId, commentId, chat = false) {
  wanted.set(deviceId, { alertId, commentId, chat });
  announce(deviceId);
}

function wantLanding(deviceId, target, chat) {
  landings.set(deviceId, { target, chat, until: Date.now() + LANDING_MS });
  announce(deviceId);
}

/** The landing wanted in `place`, or null. The same one is the same object. */
export function wantedLanding(deviceId, place, inChat) {
  const landing = landings.get(deviceId);
  if (landing?.chat && !inChat) return null;
  return landing && Date.now() < landing.until && isInPlace(landing.target, place) ? landing : null;
}

export function landingDone(deviceId, landing) {
  if (landings.get(deviceId) === landing) landings.delete(deviceId);
}

/** The chat and page can both show the task. Only the one the link opens
 *  should take the wish. */
export function takeWantedAlert(deviceId, holds) {
  const wish = wanted.get(deviceId);
  if (!wish || !holds(wish.alertId, wish.commentId, wish.chat)) return null;
  wanted.delete(deviceId);
  return wish.alertId;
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

function takeLanding(link, { deviceId, target }, chat) {
  if (chat || target.kind === "agent" || link.hash === location.hash) wantLanding(deviceId, target, chat);
}

/** Take the wishes off any pressed alert link, before it navigates. */
export function installAlertLinks(root = document) {
  const onClick = (event) => {
    const link = event.target.closest?.("[data-wants-alert], [data-lands-on]");
    if (!link || opensElsewhere(event)) return;
    const chat = link.hasAttribute("data-alert-chat");
    const landing = link.dataset.landsOn && JSON.parse(link.dataset.landsOn);
    if (link.dataset.wantsAlert) wantAlert(link.dataset.alertDevice, link.dataset.wantsAlert, landing?.target?.commentId, chat);
    if (landing) takeLanding(link, landing, chat);
  };
  root.addEventListener("click", onClick, true);
  return () => root.removeEventListener("click", onClick, true);
}
