// Needs you on a bridge that keeps alerts (#422, #425): one row per open alert
// the user holds, questions first. A row leads to the message or comment that
// raised it. An alert whose thread is gone is read and answered in its row.

import { mountAlertCard } from "./alertCard.js";
import { alertDrafts } from "./alertDrafts.js";
import { inAlertOrder, isDetached, isOpen } from "./alertModel.js";
import { endedUnseen, kindLabel } from "./alertPanelModel.js";
import { alertLink } from "./alertSource.js";
import { attentionAlertsOn, heldAlert, isResolving } from "./alertStore.js";
import { drawsAlert } from "./alertsDrawn.js";
import { alertPlain } from "./alertText.js";
import { bubbleHtml, countAlerts } from "./attentionBubble.js";
import { KEYED_LIST_ATTRIBUTE } from "./domPatch.js";
import { patchList } from "./patchList.js";
import { esc } from "./text.js";

const inScope = ({ place }, { projectId, workspaceId = null }) => place?.project_id === projectId
  && (!workspaceId || place.workspace_id === workspaceId);

/** The alerts of a project, or of one workspace in it. A detached alert has no
 *  panel, so one that ended under the reader stays here until they press Done. */
export function needsYouAlerts(deviceId, scope) {
  const ended = endedUnseen({
    drafts: alertDrafts(deviceId), held: (id) => heldAlert(deviceId, id), resolving: (id) => isResolving(deviceId, id),
  }).filter(isDetached);
  return inAlertOrder([...attentionAlertsOn(deviceId), ...ended].filter((alert) => inScope(alert, scope)));
}

const titleHtml = (deviceId, alert) => {
  const number = alert.source?.kind === "task" && alert.source.number ? `#${alert.source.number} ` : "";
  return `${bubbleHtml(countAlerts([alert]), { className: "alert-mark", describe: () => kindLabel(alert) })}
    <span class="task-dashboard-title">${esc(number + (alert.title || ""))}</span>
    <span class="task-dashboard-detail">${esc(alertPlain(deviceId, alert))}</span>`;
};

const linkedRowHtml = (deviceId, alert) => {
  const { href, attributes } = alertLink(deviceId, alert);
  return `<li class="task-dashboard-row"${drawsAlert(alert)}><a class="task-dashboard-link" href="${esc(href)}"${attributes}>${titleHtml(deviceId, alert)}</a></li>`;
};

const detachedRowHtml = (deviceId, alert, expanded) => `<li class="task-dashboard-row is-detached"${drawsAlert(alert)}>
    <button type="button" class="task-dashboard-link" data-alert-expand aria-expanded="${expanded}">${titleHtml(deviceId, alert)}</button>
    <div class="alert-card" data-alert-card ${KEYED_LIST_ATTRIBUTE}${expanded ? "" : " hidden"}></div>
  </li>`;

/** The rows' painter. It remembers which detached rows are open. */
export function createNeedsYouRows({ deviceId, nameOf }) {
  const expanded = new Set();
  const cards = new WeakMap(); // row → its card

  const expandedHere = (alert) => expanded.has(alert.id) || !isOpen(alert);

  function wire(row, alert) {
    if (!isDetached(alert)) return;
    const host = row.querySelector("[data-alert-card]");
    const button = row.querySelector("[data-alert-expand]");
    cards.set(row, mountAlertCard(host, { deviceId, nameOf }));
    button.addEventListener("click", () => {
      const open = host.hidden;
      if (open) expanded.add(alert.id);
      else expanded.delete(alert.id);
      host.hidden = !open;
      button.setAttribute("aria-expanded", String(open));
    });
  }

  return {
    paint(list, alerts) {
      const rows = patchList(list, alerts, {
        keyOf: (alert) => alert.id,
        render: (alert) => (isDetached(alert) ? detachedRowHtml(deviceId, alert, expandedHere(alert)) : linkedRowHtml(deviceId, alert)),
        wire,
      });
      rows.forEach((row, index) => cards.get(row)?.show(alerts[index]));
    },
  };
}
