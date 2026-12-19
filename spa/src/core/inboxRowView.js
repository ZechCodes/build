// One Inbox row (#1666): two compact lines. The first names the conversation
// and says when it last spoke; the second says where it lives, with the
// unread count or a working mark at its end.

import { ICON_EYE_OFF, ICON_SQUARE_CHECK } from "./icons.js";
import { harnessIconHtml } from "./harnessIcon.js";
import { inboxClock } from "./inboxRelativeTime.js";
import { esc } from "./text.js";

export const GROUP_LABELS = Object.freeze({ unread: "Unread", working: "Working", idle: "Idle", done: "Done", closed: "Closed" });

const numbered = (number) => (Number.isSafeInteger(number) ? `#${number}` : null);
const taskPlace = (row) => [numbered(row.parent?.number), numbered(row.number)].filter(Boolean).join(" › ");

const KINDS = Object.freeze({
  task: { noun: "Task", icon: () => ICON_SQUARE_CHECK, name: (row) => row.title || row.name, place: taskPlace },
  chat: { noun: "Chat", icon: (row) => harnessIconHtml(row.provider), name: (row) => row.name, place: (row) => row.detail || "Project" },
});

const kindOf = (row) => KINDS[row.kind] || KINDS.chat;

function statusOf(row) {
  if (row.closed) return "Closed";
  if (row.done) return "Done";
  return row.working ? "Working" : "Idle";
}

/** Where the row lives. A row held in a group its status no longer names says so first. */
function contextOf(row, group, status, showProject) {
  const kind = kindOf(row);
  const held = showProject && row.unreadCount === 0 && status !== GROUP_LABELS[group];
  return [held && status, showProject && row.project, showProject && row.deviceName, kind.place(row), row.facts].filter(Boolean).join(" · ");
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
export function inboxRowHtml(row, { group, activeKey, now, showProject = true, unwatch = false }) {
  const kind = kindOf(row);
  const status = statusOf(row);
  const name = kind.name(row);
  const context = contextOf(row, group, status, showProject);
  const current = row.key === activeKey ? ' aria-current="page"' : "";
  return `<div class="conversation-row" data-kind="${esc(row.kind)}">
    <button type="button" data-conversation-key="${esc(row.key)}"${current} title="${esc(name)} · ${esc(context)}">
      <span class="conversation-icon" role="img" aria-label="${kind.noun}, ${status}">${kind.icon(row)}</span>
      <span class="conversation-name">${esc(name)}</span>${clockHtml(row, now)}
      <span class="conversation-context">${esc(context)}</span>${markHtml(row)}
    </button>${unwatch && row.kind === "task" && !row.done && !row.closed ? unwatchHtml(row) : ""}</div>`;
}

const unwatchHtml = (row) => `<button type="button" class="iconbtn conversation-unwatch" data-unwatch="${esc(row.key)}"
  aria-label="Stop watching ${esc(row.title || row.name)}" title="Stop watching">${ICON_EYE_OFF}</button>`;
