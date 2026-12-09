import { esc } from "./text.js";
import { unreadBubbleHtml } from "./taskUnread.js";

function askRowHtml({ task, labels, preview, hasRequest, unread }, href) {
  const reason = [...labels, preview].filter(Boolean).join(" · ");
  return `<li class="subtask-ask"><a href="${esc(href(task))}" data-subtask-ask="${esc(task.id)}">
    <span class="subtask-ask-number">#${esc(task.number)}</span>
    <span class="subtask-ask-title" title="${esc(task.title)}">${esc(task.title || "(untitled)")}</span>
    ${unreadBubbleHtml(unread, { showUnit: true })}
    <span class="subtask-ask-reason${hasRequest ? " has-request" : ""}" title="${esc(reason)}">${esc(reason)}</span>
  </a></li>`;
}

export function subtaskAskRowsHtml(asks, href) {
  if (!asks?.length) return "";
  return `<ul class="subtask-ask-list">${asks.map((ask) => askRowHtml(ask, href)).join("")}</ul>`;
}
