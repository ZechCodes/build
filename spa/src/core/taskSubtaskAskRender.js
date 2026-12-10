import { esc } from "./text.js";
import { unreadBubbleHtml } from "./taskUnread.js";

export function subtaskAskReasonHtml({ labels, preview, hasRequest }) {
  const reason = [...labels, preview].filter(Boolean).join(" · ");
  return `<span class="subtask-ask-reason${hasRequest ? " has-request" : ""}" title="${esc(reason)}">${esc(reason)}</span>`;
}

export function subtaskAskRowHtml(ask, href) {
  const { task, unread } = ask;
  return `<li class="subtask-ask"><a href="${esc(href(task))}" data-subtask-ask="${esc(task.id)}">
    <span class="subtask-ask-number">#${esc(task.number)}</span>
    <span class="subtask-ask-title" title="${esc(task.title)}">${esc(task.title || "(untitled)")}</span>
    ${unreadBubbleHtml(unread, { showUnit: true })}
    ${subtaskAskReasonHtml(ask)}
  </a></li>`;
}

export function subtaskAskRowsHtml(asks, href) {
  if (!asks?.length) return "";
  return `<ul class="subtask-ask-list">${asks.map((ask) => subtaskAskRowHtml(ask, href)).join("")}</ul>`;
}
