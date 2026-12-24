// Subtasks filed one after another read as one line (#385): "#1, #2, and #3
// added as subtasks", under the last one's time.
//
// This is a reading of the timeline, not a change to it. Whoever draws rows
// groups them last; the timeline's own rows stay one per event, so read marks,
// counts and history pages go on working in the events the bridge answered.
// A grouped row says which rows it stands for (`rowKeysOf`).
//
// Pure: no DOM, no app state.

import { chatDayKey } from "./chatPresentation.js";
import { numberedSubtask } from "./trackerSubtaskWords.js";
import { taskUnreadKey } from "./trackerUnread.js";

/** How long after its first addition a line still takes another. */
export const ADDITION_GROUP_MS = 2 * 60_000;

/** Every timeline row a drawn row stands for. */
export const rowKeysOf = (row) => row.rowKeys ?? [row.key];

const isNumberedAddition = (row) => row.kind === "subtask_added" && Boolean(numberedSubtask(row.payload));
const isLater = (row) => row.payload.later === true;

// An unreadable stamp makes this NaN, which is inside no window.
const isNearby = (first, row) => {
  const elapsed = Date.parse(row.at) - Date.parse(first.at);
  return elapsed >= 0 && elapsed <= ADDITION_GROUP_MS;
};

const JOINS = Object.freeze([
  (first, row) => isNumberedAddition(first) && isNumberedAddition(row),
  (first, row) => isLater(first) === isLater(row),
  isNearby,
  (first, row) => chatDayKey(first.at) === chatDayKey(row.at),
]);

/** The first row's key names the line, so it keeps its place in a keyed list
 *  as more additions land. */
const groupedRow = (rows) => (rows.length === 1 ? rows[0] : {
  ...rows[0],
  at: rows.at(-1).at,
  rowKeys: rows.map((row) => row.key),
  payload: { ...rows[0].payload, additions: rows.map((row) => row.payload) },
});

/**
 * The rows with each run of nearby additions as one.
 *
 * `boundary` is the unread key of the row an Unread divider stands before, and
 * `divides(first, row)` says whether the surface draws anything else between
 * the two: neither line may land inside a group.
 */
export function groupSubtaskAdditions(rows, { boundary = null, divides = () => false } = {}) {
  const opensUnread = (row) => boundary != null && taskUnreadKey(row.key) === boundary;
  const joins = (first, row) => JOINS.every((rule) => rule(first, row)) && !opensUnread(row) && !divides(first, row);
  const groups = [];
  for (const row of rows) {
    const open = groups.at(-1);
    if (open && joins(open[0], row)) open.push(row);
    else groups.push([row]);
  }
  return groups.map(groupedRow);
}
