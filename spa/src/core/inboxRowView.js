// One Inbox row (#1666): two compact lines. The first names the conversation
// and says when it last spoke, beside its unread count or a working mark; the
// second says where it lives, with the row's menu at its end.

import { ICON_ELLIPSIS, ICON_SQUARE_CHECK } from "./icons.js";
import { harnessIconHtml } from "./harnessIcon.js";
import { inboxClock } from "./inboxRelativeTime.js";
import { esc } from "./text.js";

export const GROUP_LABELS = Object.freeze({ unread: "Unread", working: "Working", idle: "Idle", done: "Done", closed: "Closed" });

const numbered = (number) => (Number.isSafeInteger(number) ? `#${number}` : null);
const taskPlace = (row) => [numbered(row.parent?.number), numbered(row.number)].filter(Boolean).join(" › ");

const KINDS = Object.freeze({
  task: { noun: "Task", icon: () => ICON_SQUARE_CHECK, name: (row) => row.title || row.name, place: taskPlace },
  chat: { noun: "Chat", icon: harnessIconHtml, name: (row) => row.name, place: (row) => row.detail || "Project" },
});

const kindOf = (kind) => kind === "task" ? KINDS.task : KINDS.chat;

function statusOf(row) {
  if (row.closed) return "Closed";
  if (row.done) return "Done";
  return row.working ? "Working" : "Idle";
}

/** Where the row lives. A row held in a group its status no longer names says so first. */
function contextOf(row, group, status, showProject) {
  const kind = kindOf(row.kind);
  const held = showProject && row.unreadCount === 0 && status !== GROUP_LABELS[group];
  return [held && status, showProject && row.project, showProject && row.deviceName, kind.place(row), row.facts].filter(Boolean).join(" · ");
}

function clockHtml(clock) {
  if (!clock) return "";
  const date = new Date(clock.at);
  return `<time datetime="${date.toISOString()}" title="${esc(date.toLocaleString())}">${esc(clock.label)}</time>`;
}

function markHtml(unread, working) {
  if (unread) {
    return `<span class="conversation-count" role="img" aria-label="${unread} unread">${unread}</span>`;
  }
  return working ? '<span class="conversation-working" aria-hidden="true"></span>' : "";
}

/** The menu holds the watch switch, which a finished task no longer offers. */
const hasMenu = (row, unwatch) => unwatch && row.kind === "task" && !row.done && !row.closed;

/** All values used by the template. Keep destinations and read bounds on the live row. */
export function inboxRowPresentation(row, { group, activeKey, now, showProject = true, unwatch = false }) {
  const status = statusOf(row);
  const clock = inboxClock(row.lastMessageMs, now);
  return {
    key: row.key,
    kind: row.kind,
    provider: row.kind === "task" ? null : row.provider,
    name: kindOf(row.kind).name(row),
    status,
    context: contextOf(row, group, status, showProject),
    current: row.key === activeKey,
    clock: clock ? { at: row.lastMessageMs, label: clock.label } : null,
    unread: row.unreadCount > 0 ? row.unreadCount : 0,
    working: Boolean(row.working),
    menu: hasMenu(row, unwatch),
  };
}

export function inboxRowHtml(row) {
  const kind = kindOf(row.kind);
  const current = row.current ? ' aria-current="page"' : "";
  return `<div class="conversation-row" data-kind="${esc(row.kind)}">
    <button type="button" data-conversation-key="${esc(row.key)}"${current} title="${esc(row.name)} · ${esc(row.context)}">
      <span class="conversation-icon" role="img" aria-label="${kind.noun}, ${row.status}">${kind.icon(row.provider)}</span>
      <span class="conversation-name">${esc(row.name)}</span>
      <span class="conversation-meta">${markHtml(row.unread, row.working)}${clockHtml(row.clock)}</span>
      <span class="conversation-context">${esc(row.context)}</span>
    </button>${row.menu ? menuButtonHtml(row) : ""}</div>`;
}

const menuButtonHtml = (row) => `<button type="button" class="iconbtn conversation-menu" data-row-menu="${esc(row.key)}"
  aria-haspopup="menu" aria-expanded="false" aria-label="Actions for ${esc(row.name)}" title="Actions">${ICON_ELLIPSIS}</button>`;
