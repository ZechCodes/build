// One Inbox row (#1666): two compact lines. The first names the conversation,
// beside its bubble (core/attentionBubble.js) or a working mark; the second says where it lives.
// Hover and keyboard focus replace the second line with actions
// (core/inboxRowActionStrip.js). A touch hold shows them over the row's end.
// The name takes the space a clock would (#201).

import { bubbleHtml, hasAlerts } from "./attentionBubble.js";
import { ICON_TASK } from "./icons.js";
import { rowActionsHtml, stripPresentation } from "./inboxRowActionStrip.js";
import { agentIconHtml } from "./harnessIcon.js";
import { snoozeLabel } from "./snooze.js";
import { deviceLineHtml } from "./deviceChip.js";
import { projectNameText } from "./projectDevice.js";
import { esc } from "./text.js";

export const GROUP_LABELS = Object.freeze({ unread: "Unread", working: "Working", idle: "Idle", snoozed: "Snoozed", done: "Done", closed: "Closed" });

const numbered = (number) => (Number.isSafeInteger(number) ? `#${number}` : null);
const taskNumbers = (row) => [numbered(row.parent?.number), numbered(row.number)].filter(Boolean).join(" › ");
/** A task's facts, less one its column already says: a task in review is
 *  also "In review" among its facts (#202). Every other label stays verbatim. */
const taskFacts = (row) => row.factList ? row.factList.filter((fact) => fact !== row.statusLabel) : [row.facts];
/** A task says its numbers, then its board column, then what is happening to
 *  it (#201): the column survives where a narrow row cuts the line short. */
const taskPlace = (row, heldStatus) => [taskNumbers(row), row.statusLabel !== heldStatus && row.statusLabel, ...taskFacts(row)];
const chatPlace = (row) => [row.detail || "Project", row.facts];

const KINDS = Object.freeze({
  task: { noun: "Task", icon: () => ICON_TASK, name: (row) => row.title || row.name, place: taskPlace },
  chat: { noun: "Chat", icon: agentIconHtml, name: (row) => row.name, place: chatPlace },
});

const kindOf = (kind) => kind === "task" ? KINDS.task : KINDS.chat;

function statusOf(row) {
  if (row.closed) return "Closed";
  if (row.done) return "Done";
  return row.working ? "Working" : "Idle";
}

const inOrder = (...parts) => parts.filter(Boolean).join(" · ");
const placeText = ({ lead, deviceName, rest }) => inOrder(projectNameText(lead, deviceName), rest);

/** Whether the row stands in a group its status no longer names. */
const isHeld = (row, group, status) => group !== "pinned" && group !== "snoozed" && row.unreadCount === 0
  && !hasAlerts(row.alerts) && status !== GROUP_LABELS[group];

/** Where the row lives. A snooze says its end first. A row held in a group its
 *  status no longer names says so first, and a task's column does not repeat
 *  that status. `lead` ends with the project, which `deviceName` follows. */
function placeOf(row, { group, showProject, snooze }, status) {
  const kind = kindOf(row.kind);
  const held = showProject && isHeld(row, group, status);
  return {
    lead: inOrder(snooze, held && status, showProject && row.project),
    deviceName: (showProject && row.project && row.deviceName) || "",
    rest: inOrder(...kind.place(row, held && status)),
  };
}

function markHtml({ key, alerts, unread, working, showProject }) {
  const bubble = bubbleHtml({ ...alerts, unread }, { className: "conversation-count", key: `${showProject ? "status" : "project"}:${key}` });
  const busy = working && !unread && !hasAlerts(alerts);
  return bubble + (busy ? '<span class="conversation-working" aria-hidden="true"></span>' : "");
}

const noOptions = () => [];

/** All values used by the template. Keep destinations and read bounds on the live row.
 *  `optionsFor(key, now)` lists what the row offers; `askingOf(key)` names the
 *  action it asks the reader to confirm. */
export function inboxRowPresentation(row, { group, activeKey, showProject = true, now = Date.now(), optionsFor = noOptions, askingOf = () => null }) {
  const status = statusOf(row);
  const snooze = snoozeLabel(row, now);
  const snoozedPin = group === "pinned" && snooze;
  return {
    key: row.key,
    showProject,
    kind: row.kind,
    provider: row.kind === "task" ? null : row.provider,
    agentId: row.agentId,
    deviceId: row.deviceId,
    projectId: row.projectId,
    isProjectAgent: Boolean(row.isProjectAgent),
    projectBadge: row.projectBadge ?? null,
    name: kindOf(row.kind).name(row),
    status,
    snoozedPin,
    place: placeOf(row, { group, showProject, snooze: !snoozedPin && snooze }, status),
    current: row.key === activeKey,
    alerts: row.alerts,
    unread: row.unreadCount > 0 ? row.unreadCount : 0,
    working: Boolean(row.working),
    actions: stripPresentation(optionsFor(row.key, now)),
    asking: askingOf(row.key),
  };
}

/** The badge or working mark, and no cell at all without one. */
function metaHtml(row) {
  if (row.snoozedPin) {
    const label = esc(row.snoozedPin);
    return `<span class="conversation-meta"><span class="conversation-snooze" role="img" aria-label="${label}" title="${label}">zzz</span></span>`;
  }
  const visible = row.unread || hasAlerts(row.alerts) || row.working;
  return `<span class="${visible ? "conversation-meta" : "conversation-quiet"}">${markHtml(row)}</span>`;
}

export function inboxRowHtml(row) {
  const kind = kindOf(row.kind);
  const current = row.current ? ' aria-current="page"' : "";
  return `<div class="conversation-row" data-kind="${esc(row.kind)}">
    <button type="button" data-conversation-key="${esc(row.key)}"${current} title="${esc(inOrder(row.name, placeText(row.place)))}">
      <span class="conversation-icon" role="img" aria-label="${kind.noun}, ${row.status}">${kind.icon(row)}</span>
      <span class="conversation-name">${esc(row.name)}</span>
      ${metaHtml(row)}
      <span class="conversation-context">${deviceLineHtml(row.place)}</span>
    </button>${rowActionsHtml(row)}</div>`;
}
