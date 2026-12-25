// Conversations at Messages or Alerts grouped as Unread, Working, Idle, Snoozed, Done and
// Closed, narrowed by device, project and type together (#1666).
//
// Snoozed holds everything snoozed, whatever else is true of it and whether or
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

const finished = (row) => row.done || row.closed;

function finishExpiry(row) {
  const at = row.closed ? row.closedAtMs : row.doneAtMs;
  return Number.isFinite(at) ? at + DONE_VISIBLE_MS : null;
}

/** A snoozed row's `unreadCount` is already 0 (core/conversationUnread.js,
 *  core/taskUnread.js), so no total here asks about snoozes. */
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

const unreadSum = (rows) => rows.reduce((sum, row) => sum + (countsAsUnread(row) ? row.unreadCount : 0), 0);

function byLastMessageDescending(left, right) {
  const leftDated = Number.isFinite(left.lastMessageMs);
  const rightDated = Number.isFinite(right.lastMessageMs);
  if (leftDated && rightDated) return right.lastMessageMs - left.lastMessageMs;
  return Number(rightDated) - Number(leftDated);
}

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

  function leavesExpandedView(row, natural, options) {
    const previous = shownIn.get(row.key);
    if (!previous || previous === natural || promotes(row, natural, options) || !mayHold(row.key, options)) return false;
    return options.expanded.has(previous) && (natural === null || !options.expanded.has(natural));
  }

  function place(row, options) {
    const natural = naturalGroup(row, options.now);
    if (endsHold(row, natural, shownIn.get(row.key))) {
      heldIn.delete(row.key);
      return natural;
    }
    const held = placeByExistingHold(row, natural, options);
    if (held !== undefined) return held;
    if (!leavesExpandedView(row, natural, options)) return natural;
    heldIn.set(row.key, shownIn.get(row.key));
    return shownIn.get(row.key);
  }

  /** Snoozing and unsnoozing move a row at once: both are the user's own press,
   *  or the end they chose. A navigation hold also cannot retain a finished row
   *  in Unread or a discarded row in Done. */
  const endsHold = (row, natural, previous) => natural === "snoozed" || previous === "snoozed"
    || finished(row) && previous === "unread" || row.closed && previous === "done";

  function project(rows, options) {
    trackNavigation(options);
    const all = latestByKey(rows);
    const visible = all.filter((row) => matchesFilters(row, options));
    const groups = Object.fromEntries(GROUP_NAMES.map((name) => [name, []]));
    const placed = new Map();
    const matchedRows = [];
    for (const row of visible) {
      const group = place(row, options);
      if (group === null) continue;
      groups[group].push(row);
      placed.set(row.key, group);
      matchedRows.push(row);
    }
    for (const key of heldIn.keys()) if (!placed.has(key)) heldIn.delete(key);
    // Reveal Unread once when promotion would hide a
    // selected row or one still within its navigation grace period.
    const revealUnread = !options.expanded.has("unread") && groups.unread.some(row =>
      wasRead(row.key, options) && options.expanded.has(shownIn.get(row.key)));
    shownIn = placed;
    for (const name of GROUP_NAMES) groups[name].sort(byLastMessageDescending);
    const finishExpiries = visible.filter(finished).map(finishExpiry).filter((at) => at > options.now);
    const holdExpiries = [...heldIn.keys()].map((key) => holdEnds(key, options));
    const totalUnread = unreadSum(all);
    return {
      groups,
      matchedRows,
      matchCount: matchedRows.length,
      revealUnread,
      hiddenUnread: totalUnread - unreadSum(visible),
      totalUnread,
      unreadConversations: all.filter(countsAsUnread).length,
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
 *  selected one. A snoozed row is listed only under Snoozed,
 *  muted or not (#420). */
const activeInProject = (row) => !keptOut(row) && (row.kind !== "task" || !finished(row) || hasAlerts(row.alerts));

export function projectInboxGroups(status, catalog, filters) {
  const groups = new Map();
  const byProject = new Map();
  const snoozed = new Set(status.groups.snoozed);
  const matchedRows = status.matchedRows.filter((row) => !snoozed.has(row) && activeInProject(row));
  for (const row of matchedRows) {
    const id = projectGroupOf(row);
    if (!byProject.has(id)) byProject.set(id, []);
    byProject.get(id).push(row);
  }
  // An active type filter still uses the catalog's order for matching groups.
  for (const project of catalog) {
    const id = projectGroupOf(project);
    if (byProject.has(id) || includesEmptyProject(project, filters)) groups.set(id, byProject.get(id) || []);
  }
  for (const id of [...byProject.keys()].sort()) {
    if (!groups.has(id)) groups.set(id, byProject.get(id));
  }
  for (const entries of groups.values()) entries.sort(byLastMessageDescending);
  return { ...status, matchedRows, matchCount: matchedRows.length, groups: Object.fromEntries(groups) };
}
