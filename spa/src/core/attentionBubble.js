// The one bubble a row wears (#422): orange "?" while the user is asked
// something there, "!" while there is an update to clear, and the unread
// number otherwise.
//
// Reading clears the number. "?" and "!" stay until the alert itself ends.

import { attentionAlertsOn } from "./alertStore.js";
import { isAsk } from "./alertModel.js";
import { esc } from "./text.js";

export const NO_ALERTS = Object.freeze({ asks: 0, updates: 0 });

/** Whether the bridge placed the alert on this row or beneath it. */
const PLACES = Object.freeze({
  agent: ({ place }, id) => place?.agent_id === id,
  task: ({ place }, id) => Boolean(place?.task_ids?.includes(id)),
  workspace: ({ place }, id) => place?.workspace_id === id,
  project: ({ place }, id) => place?.project_id === id,
  device: () => true,
});

export function countAlerts(alerts) {
  const asks = alerts.filter(isAsk).length;
  return { asks, updates: alerts.length - asks };
}

export const addAlertCounts = (counts) => counts.reduce((total, one) => ({
  asks: total.asks + one.asks, updates: total.updates + one.updates,
}), NO_ALERTS);

/** What one row counts: `kind` names the row's place, `id` the wire's id for it. */
export function alertsAt(deviceId, kind, id = null) {
  if (kind !== "device" && !id) return NO_ALERTS;
  return countAlerts(attentionAlertsOn(deviceId).filter((alert) => PLACES[kind](alert, id)));
}

/** What several rows show between them: an alert two of them count is one alert.
 *  Each place is `{ deviceId, kind, id }`. */
export function alertsAtPlaces(places) {
  const deviceIds = [...new Set(places.map(({ deviceId }) => deviceId))];
  return addAlertCounts(deviceIds.map((deviceId) => {
    const here = places.filter((place) => place.deviceId === deviceId && place.id);
    return countAlerts(attentionAlertsOn(deviceId).filter((alert) => here.some(({ kind, id }) => PLACES[kind](alert, id))));
  }));
}

export const hasAlerts = (counts) => Boolean(counts && counts.asks + counts.updates > 0);

export const alertsOnDevices = (deviceIds) => addAlertCounts(deviceIds.map((deviceId) => alertsAt(deviceId, "device")));

const plural = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`;

const FACES = Object.freeze({
  ask: { mark: () => "?", label: ({ asks }) => plural(asks, "question"), className: " alert-ask" },
  update: { mark: () => "!", label: ({ updates }) => plural(updates, "update"), className: " alert-update" },
  unread: { mark: ({ unread }) => String(unread), label: ({ unread }) => `${unread} unread`, className: "" },
});

function faceOf({ asks = 0, updates = 0, unread = 0 }) {
  if (asks > 0) return "ask";
  if (updates > 0) return "update";
  return unread > 0 ? "unread" : null;
}

/** What the bubble says, or null for a row with nothing to say. */
export function bubbleOf(counts) {
  const kind = faceOf(counts);
  if (!kind) return null;
  const { mark, label, className } = FACES[kind];
  return { kind, mark: mark(counts), label: label(counts), className };
}

/** The bubble as markup, wearing the surface's own badge class. `describe`
 *  adds the surface's words to the accessible name; `showUnit` writes the
 *  number out as "5 unread". */
export function bubbleHtml(counts, { className = "badge inbox-unread", describe = (label) => label, showUnit = false } = {}) {
  const bubble = bubbleOf(counts);
  if (!bubble) return "";
  const label = esc(describe(bubble.label));
  return `<span class="${className}${bubble.className}" role="img" aria-label="${label}" title="${label}">${showUnit && bubble.kind === "unread" ? bubble.label : bubble.mark}</span>`;
}
