// The alerts of every device, as a paint reads them (#425): the cached record
// held in memory, less what a snooze or a level holds back. The panel, the bubbles and
// Needs you all draw from here, so they cannot disagree.

import { alertsAddress, NO_ALERT_RECORD, readAlertRecord, writeAlerts } from "./alertCache.js";
import { attentionAlerts, countsInBubbles, endedByWrite, heldByUser, isOpen, mergeAlerts, openAlerts, placeKey, sourceKey, wasPassedUp } from "./alertModel.js";
import { followAlertStanding } from "./alertStanding.js";
import { createDeviceRecordMirror } from "./deviceRecordMirror.js";
import { snoozeActive } from "./snooze.js";
import { createSnoozeClock } from "./snoozeClock.js";
import { projectVisible, subscribeSpaceView } from "./spaceView.js";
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
const clocks = new Map();
const picks = new Map();
const views = new Map(); // deviceId → what `viewOf` last derived

// Drop all derived collections before any reader can ask for a badge again.
// Notify after the shell has released readers that belonged to the old space.
subscribeSpaceView(({ deviceId }) => {
  const changed = [...views.keys()].filter(id => !deviceId || id === deviceId);
  for (const id of changed) views.delete(id);
  queueMicrotask(() => changed.forEach(announce));
});

const visibleAlert = (deviceId, alert) => projectVisible(deviceId, alert.place?.project_id);

// Keep an unconfirmed choice in this tab only. Never hide a newer revision
// (another device may have answered while the request was in flight).
function shown(deviceId, alert) {
  const pick = picks.get(deviceId)?.get(alert.id);
  return pick && pick.revision === alert.revision ? { ...alert, snooze: pick.snooze } : alert;
}

function refresh(deviceId) {
  if (!clocks.has(deviceId)) clocks.set(deviceId, createSnoozeClock(() => refresh(deviceId)));
  clocks.get(deviceId).follow(openAlerts(mirror.get(deviceId)).map((alert) => shown(deviceId, alert)));
  announce(deviceId);
}

mirror.onChange((deviceId) => {
  standings.follow(deviceId, openAlerts(mirror.get(deviceId)));
  refresh(deviceId);
});

/** The local lookup of the alerts' source rows, if still outstanding. */
export const pendingAlertSources = standings.pending;

/** A fallback for task panels when the alert counts on an agent. */
export const alertTaskParents = (deviceId) => standings.of(deviceId).parents;

// A row can be unsnoozed from its alert panel. Keep newer deadlines from
// other devices even when an earlier Unsnooze is still in flight.
function rowSnoozes(deviceId) {
  const { snoozed } = standings.of(deviceId);
  const waiting = picks.get(deviceId);
  if (!waiting) return snoozed;
  return new Map([...snoozed].filter(([key, row]) => waiting.get(key)?.until !== row.until));
}

function viewOf(deviceId) {
  const record = mirror.get(deviceId);
  const held = views.get(deviceId);
  if (held?.record === record) return held;
  const alerts = Object.fromEntries(Object.entries(record.alerts).filter(([, alert]) => visibleAlert(deviceId, alert)));
  const open = openAlerts({ alerts, pending: record.pending }).filter(heldByUser).map((alert) => shown(deviceId, alert));
  const { muted } = standings.of(deviceId);
  const snoozed = rowSnoozes(deviceId);
  const attention = attentionAlerts(open, snoozed);
  const active = new Set(attention);
  const quiet = open.filter((alert) => !active.has(alert));
  const view = { record, alerts, open, quiet, attention, snoozed, bubble: attention.filter((alert) => countsInBubbles(alert, muted)) };
  views.set(deviceId, view);
  return view;
}

/** Whether this device's bridge keeps levels and alerts, from the cache. */
export const keepsAlerts = (deviceId) => mirror.get(deviceId).supported === true;

/** Every open alert the user holds, snoozed or not: what a panel shows. One
 *  an agent holds is the agent's to answer, and the user sees it nowhere. */
export const openAlertsOn = (deviceId) => viewOf(deviceId).open;

/** A full list refills the cache. Only changes newer than that snapshot
 *  can be live arrivals in a panel that's already on screen. */
export const afterAlertList = (deviceId, alert) => alert.revision > mirror.get(deviceId).revision;

/** All the snoozes in effect, including both when their times overlap.
 *  Row actions name the source, even when the bubble is on another agent. */
export function alertSnoozes(deviceId, alert) {
  if (!isOpen(alert) || !heldByUser(alert)) return [];
  const { id, source, place } = alert;
  const own = snoozeActive(alert) ? [{ kind: "alert", id, until: alert.snooze.until }] : [];
  const row = viewOf(deviceId).snoozed.get(sourceKey(alert));
  if (!row) return own;
  const target = source.kind === "task"
    ? { taskId: source.task_id, number: source.number, projectId: place.project_id }
    : { agentId: source.agent_id, entityId: source.entity_id, workspaceId: place.workspace_id };
  return [...own, { kind: source.kind, id: source.task_id || source.agent_id, until: row.until, ...target }];
}

export const canSnoozeAlert = (deviceId) => mirror.get(deviceId).snoozeSupported === true;
export const snoozedAlertsOn = (deviceId) => viewOf(deviceId).quiet;

/** Show a snooze edit until the device answers or refuses it. */
function preview(deviceId, key, pick) {
  if (!picks.has(deviceId)) picks.set(deviceId, new Map());
  const device = picks.get(deviceId);
  device.set(key, pick);
  refresh(deviceId);
  return () => {
    if (device.get(key) !== pick) return;
    device.delete(key);
    if (!device.size) picks.delete(deviceId);
    refresh(deviceId);
  };
}

export const previewAlertSnooze = (deviceId, alert, snooze) =>
  preview(deviceId, alert.id, { revision: alert.revision, snooze });

export const previewUnsnoozeRow = (deviceId, { kind, id, until }) =>
  preview(deviceId, `${kind}:${id}`, { until });

/** Put the confirmed revision in the mirror before releasing the preview.
 *  The atomic disk write also retains newer pushes from another tab. */
export function confirmAlertSnooze(deviceId, alert, current) {
  if (!current()) return;
  const record = mirror.get(deviceId);
  const alerts = mergeAlerts(record.alerts, [alert]);
  return mirror.edit(deviceId, { ...record, alerts }, () => writeAlerts(deviceId, [alert], current));
}

/** Alerts asking for attention now, after both kinds of snooze. */
export const attentionAlertsOn = (deviceId) => viewOf(deviceId).attention;

/** Those of them that count in a bubble: on a muted agent or task, only the
 *  ones agents passed up. */
export const bubbleAlertsOn = (deviceId) => viewOf(deviceId).bubble;

/** Whether an agent or task (`kind`, `id`) has a question or update that agents
 *  passed up to the user. The Inbox lists it for that even while it is muted. */
export const isPassedUpOn = (deviceId, kind, id) =>
  bubbleAlertsOn(deviceId).some((alert) => wasPassedUp(alert) && placeKey(alert) === `${kind}:${id}`);

/** Cached sources can outlive the page of history they were attached to. */
export const cachedAlerts = (deviceId) => viewOf(deviceId).alerts;

/** One alert as last heard, resolved or not. */
export const heldAlert = (deviceId, alertId) => cachedAlerts(deviceId)[alertId] || null;

/** Whether this browser's own answer or clear is still to be heard back on. */
export const isResolving = (deviceId, alertId) => Boolean(mirror.get(deviceId).pending[alertId]);

/** The alert a cached message or comment carries, as it stands now: the record
 *  holds it as it was when read, and the reader's own answer shows at once. */
export function currentAlert(deviceId, alert) {
  if (!alert) return null;
  const { alerts, pending } = mirror.get(deviceId);
  // A shared task mutation can omit the reader's snooze at the same revision.
  const cached = alerts[alert.id];
  const newest = cached?.revision >= alert.revision ? cached : alert;
  if (!visibleAlert(deviceId, newest)) return null;
  const write = pending[alert.id];
  return write && isOpen(newest) ? endedByWrite(newest, write) : shown(deviceId, newest);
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
