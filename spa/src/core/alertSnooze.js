// A snooze only changes how the reader sees an open alert. The bridge owns
// its revision. Answering or clearing it can still win during this call.
import { heldByUser, isOpen } from "./alertModel.js";
import { canSnoozeAlert, confirmAlertSnooze, heldAlert, isResolving, loadAlerts, previewAlertSnooze, previewUnsnoozeRow } from "./alertStore.js";
import { scopeFor } from "./cacheScope.js";
import { noticeInThisSpace } from "./spaceNotices.js";
import { notifyCommandFailure } from "./commandRefusal.js";
import { deviceCall } from "./inboxDevices.js";
import { unsnoozeRow } from "./inboxRowActions.js";

export { canSnoozeAlert };

const unsupported = "This device does not support snoozing this alert.";

const editable = (deviceId, alert) => canSnoozeAlert(deviceId) && isOpen(alert)
  && heldByUser(alert) && !isResolving(deviceId, alert.id);

async function change(deviceId, alertId, snooze) {
  const reportFailure = noticeInThisSpace(notifyCommandFailure);
  const alert = heldAlert(deviceId, alertId);
  if (!editable(deviceId, alert)) return;
  const scope = scopeFor(deviceId);
  const verb = snooze ? "snooze" : "unsnooze";
  const release = previewAlertSnooze(deviceId, alert, snooze);
  try {
    const call = deviceCall(deviceId, `${verb} this alert`);
    const reply = snooze ? await call("alerts.snooze", { alert_id: alertId, ...snooze })
      : await call("alerts.unsnooze", { alert_id: alertId });
    if (reply?.alert?.id !== alertId) throw new Error("This device answered for another alert.");
    await confirmAlertSnooze(deviceId, reply.alert, scope.active);
  } catch (error) {
    if (scope.active()) reportFailure(error, `Could not ${verb} this alert`, unsupported);
  } finally {
    release();
  }
}

export const snoozeAlert = (deviceId, alertId, until) => change(deviceId, alertId, { until });

export async function unsnoozeAlertSource(deviceId, source) {
  const reportFailure = noticeInThisSpace(notifyCommandFailure);
  if (source.kind === "alert") return change(deviceId, source.id, undefined);
  const release = previewUnsnoozeRow(deviceId, source);
  try {
    await unsnoozeRow({ ...source, deviceId });
    await loadAlerts([deviceId]);
  } catch (error) {
    reportFailure(error, "Could not unsnooze this", "This device does not support snoozing.");
  } finally {
    release();
  }
}
