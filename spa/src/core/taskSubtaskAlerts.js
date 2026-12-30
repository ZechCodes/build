// The Sub-tasks strip counts these alerts. Show all also lists their details.

import { inAlertOrder } from "./alertModel.js";
import { kindLabel } from "./alertPanelModel.js";
import { alertLink } from "./alertSource.js";
import { bubbleAlertsOn } from "./alertStore.js";
import { alertPlain } from "./alertText.js";
import { countAlerts } from "./attentionBubble.js";
import { byTaskNumber } from "./trackerSubtaskProgress.js";

export const alertsBeneath = (deviceId, taskId) => bubbleAlertsOn(deviceId).filter(({ place, source }) =>
  source?.kind === "task" && source.task_id !== taskId && place?.task_ids?.includes(taskId));

const sourceTask = ({ source, title }) => ({ id: source.task_id, number: source.number, title });

/** One link per source, even if the alert arrives before the task list.
 *  The scoped list takes precedence over the project's cached rows. */
export function alertingSubtasks(alerts, { whole, scoped }) {
  if (!alerts.length) return [];
  const grouped = Map.groupBy(alerts, alert => alert.source.task_id);
  const tasks = new Map();
  for (const list of [whole, scoped]) {
    for (const task of list?.tasks || []) {
      if (grouped.has(task.id)) tasks.set(task.id, task);
    }
  }
  return [...grouped].map(([id, group]) => ({
    task: tasks.get(id) || sourceTask(group[0]), alerts: countAlerts(group),
  })).sort((left, right) => byTaskNumber(left.task, right.task));
}

export const subtaskAlertRows = (deviceId, alerts) => inAlertOrder(alerts).map((alert) => ({
  key: alert.id, alert,
  task: sourceTask(alert),
  labels: [kindLabel(alert)], preview: alertPlain(deviceId, alert), hasRequest: true,
  unread: 0, alerts: countAlerts([alert]), link: alertLink(deviceId, alert),
}));
