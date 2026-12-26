// The alerts of every device, as a paint reads them (#425): the cached record
// held in memory, less what a snooze or a level holds back. The panel, the bubbles and
// Needs you all draw from here, so they cannot disagree.

import { alertsAddress, NO_ALERT_RECORD, readAlertRecord } from "./alertCache.js";
import { attentionAlerts, countsInBubbles, endedByWrite, heldByUser, isOpen, mergeAlerts, openAlerts, placeKey, wasPassedUp } from "./alertModel.js";
import { followAlertStanding } from "./alertStanding.js";
import { createDeviceRecordMirror } from "./deviceRecordMirror.js";
import { subscribeCache } from "./localCache.js";

const mirror = createDeviceRecordMirror({
  read: readAlertRecord,
  subscribe: (deviceId, listener) => subscribeCache(alertsAddress(deviceId), listener),
  empty: NO_ALERT_RECORD,
});

const listeners = new Set();
const announce = (deviceId) => {
  views.delete(deviceId);
  for (const listener of [...listeners]) listener(deviceId);
};

const standings = followAlertStanding(announce);
const views = new Map(); // deviceId → what `viewOf` last derived

mirror.onChange((deviceId) => {
  standings.follow(deviceId, openAlerts(mirror.get(deviceId)));
  announce(deviceId);
});

function viewOf(deviceId) {
  const record = mirror.get(deviceId);
  const held = views.get(deviceId);
  if (held?.record === record) return held;
  const open = openAlerts(record).filter(heldByUser);
  const { snoozed, muted } = standings.of(deviceId);
  const attention = attentionAlerts(open, snoozed);
  const view = { record, open, attention, bubble: attention.filter((alert) => countsInBubbles(alert, muted)) };
  views.set(deviceId, view);
  return view;
}

/** Whether this device's bridge keeps levels and alerts, from the cache. */
export const keepsAlerts = (deviceId) => mirror.get(deviceId).supported === true;

/** Every open alert the user holds, snoozed or not: what a panel shows. One
 *  an agent holds is the agent's to answer, and the user sees it nowhere. */
export const openAlertsOn = (deviceId) => viewOf(deviceId).open;

/** The open alerts that ask for the user now: held by them, source not snoozed. */
export const attentionAlertsOn = (deviceId) => viewOf(deviceId).attention;

/** Those of them that count in a bubble: on a muted agent or task, only the
 *  ones agents passed up. */
export const bubbleAlertsOn = (deviceId) => viewOf(deviceId).bubble;

/** Whether an agent or task (`kind`, `id`) has a question or update that agents
 *  passed up to the user. The Inbox lists it for that even while it is muted. */
export const isPassedUpOn = (deviceId, kind, id) =>
  bubbleAlertsOn(deviceId).some((alert) => wasPassedUp(alert) && placeKey(alert) === `${kind}:${id}`);

/** Cached sources can outlive the page of history they were attached to. */
export const cachedAlerts = (deviceId) => mirror.get(deviceId).alerts;

/** One alert as last heard, resolved or not. */
export const heldAlert = (deviceId, alertId) => mirror.get(deviceId).alerts[alertId] || null;

/** Whether this browser's own answer or clear is still to be heard back on. */
export const isResolving = (deviceId, alertId) => Boolean(mirror.get(deviceId).pending[alertId]);

/** The alert a cached message or comment carries, as it stands now: the record
 *  holds it as it was when read, and the reader's own answer shows at once. */
export function currentAlert(deviceId, alert) {
  const { alerts, pending } = mirror.get(deviceId);
  const newest = mergeAlerts({ [alert.id]: alert }, [alerts[alert.id]])[alert.id];
  const write = pending[alert.id];
  return write && isOpen(newest) ? endedByWrite(newest, write) : newest;
}

/** Resolves once the devices' stored alerts can be read without waiting. */
export async function loadAlerts(deviceIds) {
  await mirror.load(deviceIds);
  await standings.settled(deviceIds);
}

/** Hear any change to what the readers above answer, by device. */
export function onAlertsChanged(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
