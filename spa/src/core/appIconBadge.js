// The number on the installed app's icon (#425). An icon can show only a number:
// the unread messages, plus the open alerts the user holds. A message that is
// both counts once.

import { attentionAlertsOn } from "./alertStore.js";
import { countsAsUnread } from "./inboxGroups.js";

const sourceKey = (deviceId, { kind, task_id: taskId, agent_id: agentId }) =>
  JSON.stringify([deviceId, kind, kind === "task" ? taskId : agentId]);
const rowKey = (row) => JSON.stringify([row.deviceId, row.kind === "task" ? "task" : "agent", row.kind === "task" ? row.taskId : row.agentId]);
const raisedInMessage = ({ source }) => Boolean(source?.message_id || source?.comment_id);
const raisedMs = (alert) => Date.parse(alert.created_at || "") || 0;

/** How many of a row's unread messages are also `alerts`. The unread ones are
 *  the row's newest, so when something was said after the last alert, one of
 *  them is certainly no alert. */
function countedTwice(row, alerts) {
  if (!alerts.length) return 0;
  const saidSince = Math.max(...alerts.map(raisedMs)) < (row.lastMessageMs ?? 0);
  return Math.min(alerts.length, row.unreadCount - (saidSince ? 1 : 0));
}

/** The icon's number, from the Inbox's rows and every device's alerts. */
export function appIconCount({ rows, deviceIds, totalUnread }) {
  const bySource = new Map();
  let open = 0;
  for (const deviceId of deviceIds) {
    for (const alert of attentionAlertsOn(deviceId)) {
      open += 1;
      if (!raisedInMessage(alert)) continue;
      const key = sourceKey(deviceId, alert.source);
      bySource.set(key, [...(bySource.get(key) || []), alert]);
    }
  }
  return rows.filter(countsAsUnread)
    .reduce((count, row) => count - countedTwice(row, bySource.get(rowKey(row)) || []), totalUnread + open);
}

let shown = null;

/** Write it on the icon, where the browser has one. */
export function paintAppIcon(count, navigator = globalThis.navigator) {
  if (count === shown || !navigator?.setAppBadge) return;
  shown = count;
  const written = count ? navigator.setAppBadge(count) : navigator.clearAppBadge();
  // Refused until the app is installed or may notify: ask again next time.
  Promise.resolve(written).catch(() => { shown = null; });
}
