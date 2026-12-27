// The open alerts raised beneath a parent task, as its sub-task strip and
// sheet list them (#425): one row per alert, leading to where it was raised.

import { inAlertOrder } from "./alertModel.js";
import { kindLabel } from "./alertPanelModel.js";
import { alertLink } from "./alertSource.js";
import { bubbleAlertsOn } from "./alertStore.js";
import { alertPlain } from "./alertText.js";
import { countAlerts } from "./attentionBubble.js";

export const alertsBeneath = (deviceId, taskId) => bubbleAlertsOn(deviceId).filter(({ place, source }) =>
  source?.kind === "task" && source.task_id !== taskId && place?.task_ids?.includes(taskId));

export const subtaskAlertRows = (deviceId, alerts) => inAlertOrder(alerts).map((alert) => ({
  key: alert.id, alert,
  task: { id: alert.source.task_id, number: alert.source.number, title: alert.title },
  labels: [kindLabel(alert)], preview: alertPlain(deviceId, alert), hasRequest: true,
  unread: 0, alerts: countAlerts([alert]), link: alertLink(deviceId, alert),
}));
