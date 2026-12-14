// Watched conversations grouped as Unread / Working / Idle / Done (#1614).
//
// Pure over its inputs except for one piece of memory: the active row is
// held in the expanded group it was shown in for HOLD_MS after it would move
// into a collapsed group or age out, so the conversation the user is reading
// does not jump away under them. The caller schedules a redraw at `nextAt`.

export const GROUP_NAMES = Object.freeze(["unread", "working", "idle", "done"]);
export const DONE_VISIBLE_MS = 72 * 3600 * 1000;
export const HOLD_MS = 5000;

const doneExpiry = (row) => (Number.isFinite(row.doneAtMs) ? row.doneAtMs + DONE_VISIBLE_MS : null);

/** The row's own group at `now`, or null once a finished row has aged out.
 * Unread always wins; unknown completion time is not evidence of age. */
function naturalGroup(row, now) {
  if (row.unreadCount > 0) return "unread";
  if (row.done) return (doneExpiry(row) ?? Infinity) > now ? "done" : null;
  return row.working ? "working" : "idle";
}

const isNewer = (candidate, kept) =>
  Number.isFinite(candidate.lastMessageMs) && !(kept.lastMessageMs >= candidate.lastMessageMs);

/** One row per key, the one with the latest message, at its first position. */
function latestByKey(rows) {
  const latest = new Map();
  for (const row of rows) {
    const kept = latest.get(row.key);
    if (!kept || isNewer(row, kept)) latest.set(row.key, row);
  }
  return [...latest.values()];
}

const matchesFilters = (row, { projectKey, kind }) =>
  (projectKey == null || row.projectKey === projectKey) && (kind == null || row.kind === kind);

const unreadSum = (rows) => rows.reduce((sum, row) => sum + (row.unreadCount > 0 ? row.unreadCount : 0), 0);

function byLastMessageDescending(left, right) {
  const leftDated = Number.isFinite(left.lastMessageMs);
  const rightDated = Number.isFinite(right.lastMessageMs);
  if (leftDated && rightDated) return right.lastMessageMs - left.lastMessageMs;
  return Number(rightDated) - Number(leftDated);
}

const earliest = (times) => times.reduce((min, at) => (at != null && (min == null || at < min) ? at : min), null);

export function createInboxGroups() {
  let filterKey = null;
  let shownIn = new Map();
  const holds = new Map();

  function resetOnFilterChange({ projectKey, kind }) {
    const next = JSON.stringify([projectKey ?? null, kind ?? null]);
    if (next === filterKey) return;
    filterKey = next;
    shownIn = new Map();
    holds.clear();
  }

  /** An existing hold keeps the row until it expires, the row returns, the
   * group is collapsed or unread promotes it. Returns undefined when none. */
  function placeByExistingHold(row, natural, { expanded, now }) {
    const hold = holds.get(row.key);
    if (!hold) return undefined;
    const keeps = natural !== "unread" && natural !== hold.group && hold.until > now && expanded.has(hold.group);
    if (keeps) return hold.group;
    holds.delete(row.key);
    return natural;
  }

  function leavesExpandedView(row, natural, { expanded, activeKey }) {
    const previous = shownIn.get(row.key);
    if (row.key !== activeKey || !previous || previous === natural || natural === "unread") return false;
    return expanded.has(previous) && (natural === null || !expanded.has(natural));
  }

  function place(row, options) {
    const natural = naturalGroup(row, options.now);
    const held = placeByExistingHold(row, natural, options);
    if (held !== undefined) return held;
    if (!leavesExpandedView(row, natural, options)) return natural;
    const leftAt = natural === null ? doneExpiry(row) : options.now;
    const until = leftAt + HOLD_MS;
    if (until <= options.now) return natural;
    holds.set(row.key, { group: shownIn.get(row.key), until });
    return shownIn.get(row.key);
  }

  function project(rows, options) {
    resetOnFilterChange(options);
    const all = latestByKey(rows);
    const visible = all.filter((row) => matchesFilters(row, options));
    const groups = Object.fromEntries(GROUP_NAMES.map((name) => [name, []]));
    const placed = new Map();
    for (const row of visible) {
      const group = place(row, options);
      if (group === null) continue;
      groups[group].push(row);
      placed.set(row.key, group);
    }
    for (const key of holds.keys()) if (!placed.has(key)) holds.delete(key);
    shownIn = placed;
    for (const name of GROUP_NAMES) groups[name].sort(byLastMessageDescending);
    const doneExpiries = visible.filter((row) => naturalGroup(row, options.now) === "done").map(doneExpiry);
    const totalUnread = unreadSum(all);
    return {
      groups,
      hiddenUnread: totalUnread - unreadSum(visible),
      totalUnread,
      nextAt: earliest([...doneExpiries, ...[...holds.values()].map((hold) => hold.until)]),
    };
  }

  return { project };
}
