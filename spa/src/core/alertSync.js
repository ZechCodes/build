// Keeps each device's cached alerts current (#425): the open ones are listed
// whenever its bridge greets, and `alerts.changed` carries every change after
// that. Paints nothing.

import { App } from "../appState.js";
import { resumeAlertWrites } from "./alertActions.js";
import { writeAlerts, writeOpenAlerts } from "./alertCache.js";
import { onAlertsChangedPush } from "./alertEvents.js";
import { isOpen } from "./alertModel.js";
import { bridgeAdapter, onBridgeGreeted } from "./changeEvents.js";

const PAGE_LIMIT = 200;
const RETRY_DELAYS_MS = [2_000, 15_000, 60_000];

/** The greeting this work was started under; false once another stands. */
function sessionFence(deviceId) {
  const adapter = bridgeAdapter(deviceId);
  const epoch = App.accountEpoch;
  const current = () => bridgeAdapter(deviceId) === adapter && App.accountEpoch === epoch;
  return { adapter, current };
}

/** Every page of open alerts. The first page's revision is the read's: a
 *  change made while later pages load arrives as a push newer than it. */
async function readOpenAlerts({ adapter, current }, projectId) {
  const alerts = [];
  let revision = null;
  let cursor = null;
  do {
    const page = await adapter.call("alerts.list", {
      ...(projectId ? { project_id: projectId } : {}), ...(cursor ? { cursor } : {}), limit: PAGE_LIMIT,
    });
    if (!current()) return null;
    alerts.push(...page.alerts);
    revision ??= page.revision;
    cursor = page.next_cursor || null;
  } while (cursor);
  return { alerts, revision, projectId };
}

async function refresh(deviceId, fence, projectId = null, attempt = 0) {
  try {
    const read = await readOpenAlerts(fence, projectId);
    if (read) await writeOpenAlerts(deviceId, read, fence.current);
  } catch (error) {
    if (!fence.current()) return;
    console.warn("alerts could not be listed:", error?.message || String(error));
    if (attempt >= RETRY_DELAYS_MS.length) return;
    setTimeout(() => {
      if (fence.current()) void refresh(deviceId, fence, projectId, attempt + 1);
    }, RETRY_DELAYS_MS[attempt]);
  }
}

async function greeted(deviceId) {
  const fence = sessionFence(deviceId);
  if (!fence.adapter?.capabilities.alerts?.v1) return;
  await refresh(deviceId, fence);
  if (fence.current()) await resumeAlertWrites(deviceId);
}

async function changed(deviceId, { project_id: projectId, alerts = [], truncated }) {
  const fence = sessionFence(deviceId);
  if (truncated) await refresh(deviceId, fence, projectId);
  else await writeAlerts(deviceId, alerts, fence.current);
  // One of these may have been ended by a write whose reply was lost.
  if (alerts.some((alert) => !isOpen(alert)) && fence.current()) await resumeAlertWrites(deviceId);
}

export function startAlertSync() {
  const stops = [
    onBridgeGreeted((deviceId) => void greeted(deviceId)),
    onAlertsChangedPush((deviceId, event) => void changed(deviceId, event)),
  ];
  return () => stops.forEach((stop) => stop());
}
