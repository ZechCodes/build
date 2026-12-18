// One Inbox row (#1666): two compact lines. The first names the conversation
// and says when it last spoke; the second says where it lives, with the
// unread count or a working mark at its end.

import { ICON_MESSAGE_CIRCLE, ICON_SQUARE_CHECK } from "./icons.js";
import { inboxClock } from "./inboxRelativeTime.js";
import { esc } from "./text.js";

export const GROUP_LABELS = Object.freeze({ unread: "Unread", working: "Working", idle: "Idle", done: "Done", closed: "Closed" });

const numbered = (number) => (Number.isSafeInteger(number) ? `#${number}` : null);
const taskPlace = (row) => [numbered(row.parent?.number), numbered(row.number)].filter(Boolean).join(" › ");

const KINDS = Object.freeze({
  task: { noun: "Task", icon: ICON_SQUARE_CHECK, name: (row) => row.title || row.name, place: taskPlace, agent: () => null },
  chat: { noun: "Chat", icon: ICON_MESSAGE_CIRCLE, name: (row) => row.name, place: (row) => row.detail || "Project",
    agent: (row) => (row.name === row.agentName ? null : row.agentName) },
});

const kindOf = (row) => KINDS[row.kind] || KINDS.chat;

function statusOf(row) {
  if (row.closed) return "Closed";
  if (row.done) return "Done";
  return row.working ? "Working" : "Idle";
}

/** Where the row lives. A row held in a group its status no longer names says so first. */
function contextOf(row, group, status) {
  const kind = kindOf(row);
  const held = row.unreadCount === 0 && status !== GROUP_LABELS[group];
  return [held && status, row.project, row.deviceName, kind.place(row), kind.agent(row), row.facts].filter(Boolean).join(" · ");
}

function clockHtml(row, now) {
  const clock = inboxClock(row.lastMessageMs, now);
  if (!clock) return "";
  const date = new Date(row.lastMessageMs);
  return `<time datetime="${date.toISOString()}" title="${esc(date.toLocaleString())}">${esc(clock.label)}</time>`;
}

function markHtml(row) {
  if (row.unreadCount > 0) {
    return `<span class="conversation-count" role="img" aria-label="${row.unreadCount} unread">${row.unreadCount}</span>`;
  }
  return row.working ? '<span class="conversation-working" aria-hidden="true"></span>' : "";
}

/** `view` is `{ group, activeKey, now }`. */
export function inboxRowHtml(row, { group, activeKey, now }) {
  const kind = kindOf(row);
  const status = statusOf(row);
  const name = kind.name(row);
  const context = contextOf(row, group, status);
  const current = row.key === activeKey ? ' aria-current="page"' : "";
  return `<div class="conversation-row" data-kind="${esc(row.kind)}">
    <button type="button" data-conversation-key="${esc(row.key)}"${current} title="${esc(name)} · ${esc(context)}">
      <span class="conversation-icon" role="img" aria-label="${kind.noun}, ${status}">${kind.icon}</span>
      <span class="conversation-name">${esc(name)}</span>${clockHtml(row, now)}
      <span class="conversation-context">${esc(context)}</span>${markHtml(row)}
    </button></div>`;
}
