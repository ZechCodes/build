// Conversations at Messages or Alerts grouped as Unread, Working, Idle, Snoozed, Done and
// Closed, narrowed by device, project and type together (#1666).
//
// Pins stay above the folds, even when snoozed, muted or past their expiry.
// Snoozed holds every other snoozed row, whatever else is true of it and whether or
// not it is muted, until its snooze ends (#343). Nothing announces the
// end, so it is one of the moments `nextAt` names.
//
// Pure over its inputs except for one piece of memory: a row that would move
// out of the expanded group it was shown in, into a collapsed group or out of
// the list, stays in that group while it is the active row and for HOLD_MS
// after the user navigates away, so the conversation being read does not jump
// away under them. A change first arriving within those HOLD_MS is held the
// same way. So is a change to the row whose action buttons are open
// (`engagedKey`), so they are not taken from under the reader. Completion ends any Unread hold immediately. The caller schedules
// a redraw at `nextAt`.

import { hasAlerts } from "./attentionBubble.js";
import { isMuted } from "./attentionLevel.js";
import { accepts } from "./inboxFilters.js";
import { nextSnoozeEnd, snoozeActive } from "./snooze.js";

export const GROUP_NAMES = Object.freeze(["unread", "working", "idle", "snoozed", "done", "closed"]);
export const DONE_VISIBLE_MS = 72 * 3600 * 1000;
export const HOLD_MS = 5000;

const STATUS_ORDER = ["pinned", ...GROUP_NAMES];
const finished = (row) => row.done || row.closed;

function finishExpiry(row) {
  const at = row.closed ? row.closedAtMs : row.doneAtMs;
  return Number.isFinite(at) ? at + DONE_VISIBLE_MS : null;
}

/** For message totals, a snoozed row's `unreadCount` is already 0
 *  (core/conversationUnread.js, core/taskUnread.js). */
export const countsAsUnread = (row) => !finished(row) && row.unreadCount > 0;

/** Whether the row waits for the user: something unread, or an open alert,
 *  which neither reading nor finishing the work ends. */
const waitsForUser = (row) => hasAlerts(row.alerts) || countsAsUnread(row);

/** Whether the row's level keeps it out: a muted one is listed only for its
 *  snooze, or for an alert that agents passed up to the user (#579). */
const keptOut = (row) => isMuted(row) && !row.passedUp;

/** The row's own group at `now`, or null once it has none: a finished row
 *  that aged out, or one its level keeps out. */
function naturalGroup(row, now) {
  if (snoozeActive(row, now)) return "snoozed";
  return keptOut(row) ? null : listedGroup(row, now);
}

function listedGroup(row, now) {
  if (waitsForUser(row)) return "unread";
  if (finished(row)) {
    if ((finishExpiry(row) ?? -Infinity) <= now) return null;
    return row.closed ? "closed" : "done";
  }
  return row.working ? "working" : "idle";
}

const isNewer = (candidate, kept) =>
  Number.isFinite(candidate.lastMessageMs) && (!Number.isFinite(kept.lastMessageMs) || candidate.lastMessageMs > kept.lastMessageMs);

/** One row per key, the one with the latest message, at its first position. */
function latestByKey(rows) {
  const latest = new Map();
  for (const row of rows) {
    const kept = latest.get(row.key);
    if (!kept || isNewer(row, kept)) latest.set(row.key, row);
  }
  return [...latest.values()];
}

const FILTERED_FIELDS = Object.freeze({ deviceId: "deviceIds", projectKey: "projectKeys", kind: "kinds" });

/** Devices, projects and types combine: every list must accept the row. */
const matchesFilters = (row, filters) =>
  Object.entries(FILTERED_FIELDS).every(([field, list]) => accepts(filters[list], row[field]));

export const unreadSum = (rows) => rows.reduce((sum, row) => sum + (countsAsUnread(row) ? row.unreadCount : 0), 0);

function byLastMessageDescending(left, right) {
  const leftDated = Number.isFinite(left.lastMessageMs);
  const rightDated = Number.isFinite(right.lastMessageMs);
  if (leftDated && rightDated) return right.lastMessageMs - left.lastMessageMs;
  return Number(rightDated) - Number(leftDated);
}

// Bridge timestamps are fixed-width UTC. Preserve the sub-millisecond
// places, and let every device break a tie in the same order.
const compareText = (left, right) => left < right ? -1 : Number(left > right);
const byPinTime = (left, right) => compareText(left.inbox_pinned_at, right.inbox_pinned_at) || compareText(left.key, right.key);

const earliest = (times) => times.reduce((min, at) => (at != null && (min == null || at < min) ? at : min), null);

export function createInboxGroups() {
  let shownIn = new Map();
  const heldIn = new Map();
  let lastActiveKey = null;
  const graceUntil = new Map();

  /** Leaving a row starts its HOLD_MS grace; while active its hold is indefinite. */
  function trackNavigation({ activeKey = null, now }) {
    if (activeKey !== lastActiveKey && lastActiveKey !== null) graceUntil.set(lastActiveKey, now + HOLD_MS);
    lastActiveKey = activeKey;
    for (const [key, until] of graceUntil) if (until <= now) graceUntil.delete(key);
  }

  const wasRead = (key, { activeKey }) => key === activeKey || graceUntil.has(key);
  const mayHold = (key, options) => key === options.engagedKey || wasRead(key, options);
  function holdEnds(key, { activeKey, engagedKey, now }) {
    if (key === activeKey) return null;
    return graceUntil.get(key) ?? (key === engagedKey ? now + HOLD_MS : null);
  }

  /** An existing hold lasts until the row returns, its grace ends, the group
   * is collapsed or unread promotes it. Returns undefined when none. */
  function placeByExistingHold(row, natural, options) {
    const group = heldIn.get(row.key);
    if (group === undefined) return undefined;
    const keeps = !promotes(row, natural, options) && natural !== group && mayHold(row.key, options) && options.expanded.has(group);
    if (keeps) return group;
    heldIn.delete(row.key);
    return natural;
  }

  /** Something new for the user moves a row to Unread at once, unless Unread
   *  is collapsed and would hide the buttons the reader has open. */
  const promotes = (row, natural, options) => natural === "unread" && (row.key !== options.engagedKey || wasRead(row.key, options));

  function leavesExpandedView(row, natural, options, previous) {
    if (!previous || previous === natural || promotes(row, natural, options) || !mayHold(row.key, options)) return false;
    return options.expanded.has(previous) && (natural === null || !options.expanded.has(natural));
  }

  function place(row, natural, options) {
    const previous = shownIn.get(row.key);
    // Pins change placement only, after unread counts and filters. Like
    // snoozes, both pinning and unpinning override a reading hold.
    if (row.inbox_pinned_at || previous?.group === "pinned" || endsHold(row, natural, previous)) {
      heldIn.delete(row.key);
      return row.inbox_pinned_at ? "pinned" : natural;
    }
    const held = placeByExistingHold(row, natural, options);
    if (held !== undefined) return held;
    if (!leavesExpandedView(row, natural, options, previous?.group)) return natural;
    heldIn.set(row.key, previous.group);
    return previous.group;
  }

  /** Snoozing and unsnoozing move a row at once: both are the user's own press,
   *  or the end they chose. A quiet alert that was already there should
   *  not interfere with reading a later message in the same chat. */
  const endsHold = (row, natural, { group, alerted } = {}) => natural === "snoozed" || group === "snoozed"
    || group === "unread" && (finished(row) || alerted && row.hasSnoozedAlert)
    || group === "done" && row.closed;

  function project(rows, options) {
    trackNavigation(options);
    const all = latestByKey(rows);
    const unreadRows = [];
    const visible = [];
    const groups = Object.fromEntries(STATUS_ORDER.map((name) => [name, []]));
    const placed = new Map();
    const matchedRows = [];
    for (const row of all) {
      // Back counts waiting rows before filters and navigation holds.
      const natural = naturalGroup(row, options.now);
      if (natural === "unread") unreadRows.push(row);
      if (!matchesFilters(row, options)) continue;
      visible.push(row);
      const group = place(row, natural, options);
      if (group === null) continue;
      groups[group].push(row);
      placed.set(row.key, { group, alerted: hasAlerts(row.alerts) });
      matchedRows.push(row);
    }
    for (const key of heldIn.keys()) if (!placed.has(key)) heldIn.delete(key);
    shownIn = placed;
    if (groups.pinned.length) groups.pinned.sort(byPinTime);
    else delete groups.pinned;
    for (const name of GROUP_NAMES) groups[name].sort(byLastMessageDescending);
    const finishExpiries = visible.filter(row => !row.inbox_pinned_at && finished(row)).map(finishExpiry).filter((at) => at > options.now);
    const holdExpiries = [...heldIn.keys()].map((key) => holdEnds(key, options));
    const totalUnread = unreadSum(all);
    return {
      groups,
      matchedRows,
      matchCount: matchedRows.length,
      hiddenUnread: totalUnread - unreadSum(visible),
      totalUnread,
      unreadRows,
      unreadConversations: unreadRows.length,
      nextAt: earliest([...finishExpiries, ...holdExpiries, nextSnoozeEnd(all, options.now)]),
    };
  }

  return { project };
}

const projectGroupOf = (row) => `project:${row.projectKey || "unassigned"}`;

/** Keep the order of the account feed's registration lists. Unknown projects
 * follow the registry in key order, independent of their rows' activity. */
const includesEmptyProject = (project, filters) => !filters.kinds?.length && matchesFilters(project, filters);

/** The project grouping lists a task only while it is open (#201) or has an
 *  open alert (#578): a Done or Closed task has left the project's work. Agent
 *  rows stay whatever their state. No hold keeps a finished task, even a
 *  selected one. An unpinned snoozed row is listed only under Snoozed,
 *  muted or not (#420). */
const activeInProject = (row) => !keptOut(row) && (row.kind !== "task" || !finished(row) || hasAlerts(row.alerts));

function rowsByProject(matchedRows) {
  const byProject = new Map();
  for (const row of matchedRows) {
    if (row.inbox_pinned_at) continue;
    const id = projectGroupOf(row);
    if (!byProject.has(id)) byProject.set(id, []);
    byProject.get(id).push(row);
  }
  for (const entries of byProject.values()) entries.sort(byLastMessageDescending);
  return byProject;
}

export function projectInboxGroups(status, catalog, filters) {
  const groups = new Map();
  const snoozed = new Set(status.groups.snoozed);
  const matchedRows = status.matchedRows.filter((row) => !snoozed.has(row) && (row.inbox_pinned_at || activeInProject(row)));
  const byProject = rowsByProject(matchedRows);
  if (status.groups.pinned) groups.set("pinned", status.groups.pinned);
  // An active type filter still uses the catalog's order for matching groups.
  for (const project of catalog) {
    const id = projectGroupOf(project);
    if (byProject.has(id) || includesEmptyProject(project, filters)) groups.set(id, byProject.get(id) || []);
  }
  for (const id of [...byProject.keys()].sort()) {
    if (!groups.has(id)) groups.set(id, byProject.get(id));
  }
  return { ...status, matchedRows, matchCount: matchedRows.length, groups: Object.fromEntries(groups) };
}
