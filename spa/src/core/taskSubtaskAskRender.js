import { drawsAlert } from "./alertsDrawn.js";
import { esc } from "./text.js";
import { unreadBubbleHtml } from "./taskUnread.js";

/** A task can hold several open alerts, each its own row. */
export const askKey = (ask) => ask.key ?? ask.task.id;

export function subtaskAskReasonHtml({ labels, preview, hasRequest, alert }) {
  const reason = [...labels, preview].filter(Boolean).join(" · ");
  const question = preview && alert ? `<span${drawsAlert(alert)}>${esc(preview)}</span>` : esc(preview);
  const words = [...labels.map(esc), question].filter(Boolean).join(" · ");
  return `<span class="subtask-ask-reason${hasRequest ? " has-request" : ""}" title="${esc(reason)}">${words}</span>`;
}

export function subtaskAskRowHtml(ask, href) {
  const { task, unread, alerts, link } = ask;
  return `<li class="subtask-ask"><a href="${esc(link?.href ?? href(task))}" data-subtask-ask="${esc(task.id)}"${link?.attributes || ""}>
    <span class="subtask-ask-number">#${esc(task.number)}</span>
    <span class="subtask-ask-title" title="${esc(task.title)}">${esc(task.title || "(untitled)")}</span>
    ${unreadBubbleHtml(unread, { showUnit: true, alerts, key: `reason:${askKey(ask)}` })}
    ${subtaskAskReasonHtml(ask)}
  </a></li>`;
}

export function subtaskAskRowsHtml(asks, href) {
  if (!asks?.length) return "";
  return `<ul class="subtask-ask-list">${asks.map((ask) => subtaskAskRowHtml(ask, href)).join("")}</ul>`;
}
