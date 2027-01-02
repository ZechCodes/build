// A place has one pill. Reading clears only its number. An ask takes
// precedence over an update, and each mark stays until its alert ends.

import "./attentionPillMotion.js";
import "../styles/attentionPill.css";
import { bubbleAlertsOn, snoozedAlertsOn } from "./alertStore.js";
import { isAsk } from "./alertModel.js";
import { patchElement } from "./domPatch.js";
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
export function hasSnoozedAlertAt({ deviceId, kind, id }) {
  return snoozedAlertsOn(deviceId).some((alert) => PLACES[kind](alert, id));
}

export function alertsAt(deviceId, kind, id = null) {
  if (kind !== "device" && !id) return NO_ALERTS;
  return countAlerts(bubbleAlertsOn(deviceId).filter((alert) => PLACES[kind](alert, id)));
}

/** What several rows show between them: an alert two of them count is one alert.
 *  Each place is `{ deviceId, kind, id }`. */
export function alertsAtPlaces(places) {
  const deviceIds = [...new Set(places.map(({ deviceId }) => deviceId))];
  return addAlertCounts(deviceIds.map((deviceId) => {
    const here = places.filter((place) => place.deviceId === deviceId && place.id);
    return countAlerts(bubbleAlertsOn(deviceId).filter((alert) => here.some(({ kind, id }) => PLACES[kind](alert, id))));
  }));
}

export const hasAlerts = (counts) => Boolean(counts && counts.asks + counts.updates > 0);

export const alertsOnDevices = (deviceIds) => addAlertCounts(deviceIds.map((deviceId) => alertsAt(deviceId, "device")));

const plural = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`;

const unreadWords = (count) => `${count} unread`;

function numberOf(unread, compact) {
  if (!(unread > 0)) return "";
  if (compact && unread > 99) return compact === "99" ? "99" : "99+";
  return String(unread);
}

/** Keep the exact count in words even on a control with a display limit. */
export function bubbleOf({ asks, updates, unread }, { compact, countOnly, unreadLabel = unreadWords } = {}) {
  const number = numberOf(unread, compact);
  if (countOnly && !number) return null;
  const words = number && unreadLabel(unread);
  const alertBubble = (kind, mark, alert) => ({
    kind, mark: countOnly ? "" : mark, number,
    label: (countOnly ? [words, alert] : [alert, words]).filter(Boolean).join(", "),
    className: ` alert-${kind}`,
  });
  if (asks > 0) return alertBubble("ask", "?", plural(asks, "question"));
  if (updates > 0) return alertBubble("update", "!", plural(updates, "update"));
  return number ? { kind: "unread", mark: number, number, label: words, className: "" } : null;
}

function pillHtml(bubble, { className = "badge inbox-unread", describe = (label) => label, showUnit, key, keepClass }) {
  const identity = key ? ` data-pill-key="${esc(key)}"` : "";
  if (!bubble) {
    if (!key) return "";
    return `<attention-pill${identity}${keepClass ? ` class="${esc(className)}"` : ""} hidden data-face=""></attention-pill>`;
  }
  const label = esc(describe(bubble.label));
  const mark = bubble.kind === "unread" ? "" : bubble.mark;
  const number = esc(showUnit && !mark ? bubble.label : bubble.number);
  // Keep colour changes animated even if the number stays the same.
  const face = `${bubble.kind}:${mark}${number}`;
  return `<attention-pill${identity} class="${esc(className)}${bubble.className}" role="img" aria-label="${label}" title="${label}" data-face="${face}"><span>${mark}</span><span>${number}</span></attention-pill>`;
}

/** A key leaves an invisible anchor on quiet rows, so the first arrival can
 *  animate on a standing row without animating a newly mounted row. */
export function bubbleHtml(counts, options = {}) {
  return pillHtml(bubbleOf(counts, options), options);
}

// Each standing control has a fixed format. Skip parsing and patching on
// feed redraws with the same place and exact (uncapped) counts.
function alreadyPainted(element, key, bubble) {
  return element.dataset.pillKey === key && element.hasAttribute("data-face")
    && element.getAttribute("aria-label") === (bubble?.label ?? null);
}

/** Standing controls keep their own hooks and the identity set at mount. */
export function paintBubble(element, counts, options = {}) {
  const bubble = bubbleOf(counts, options);
  const key = options.key || element.dataset.pillKey || options.className || "badge";
  if (alreadyPainted(element, key, bubble)) return bubble;
  const template = element.ownerDocument.createElement("template");
  template.innerHTML = pillHtml(bubble, { ...options, key });
  const next = template.content.firstElementChild;
  for (const { name, value } of element.attributes) {
    if (name.startsWith("data-") && !next.hasAttribute(name)) next.setAttribute(name, value);
  }
  patchElement(element, next);
  return bubble;
}
