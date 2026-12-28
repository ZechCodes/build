// The visit's opening boundary and the live read cursor have different lifetimes.
import { latestTaskMark, taskUnreadKey, taskUnreadRules, taskWatchBaseline } from "./trackerUnread.js";

const keyOf = (mark) => taskUnreadKey(mark) ?? "";
const floorOf = (task, rows) => latestTaskMark(task.read_through, taskWatchBaseline(rows, task));
const unreadAfter = (row, floor) => keyOf(row.key) > floor && taskUnreadRules.eligible(row);

function needsEarlierRows({ task, rows, partial, head }, floor) {
  if (!partial || (head && keyOf(head) <= floor)) return false;
  if (!task.watched) return !floor || !rows.some((row) => keyOf(row.key) === floor);
  // Watched summaries can prove that all unread activity is in this window.
  const count = rows.filter((row) => unreadAfter(row, floor)).length;
  return !Number.isSafeInteger(task.unread_count) || task.unread_count > count;
}

export function createTaskTimelineVisit() {
  let firstVisit = false;
  let opening = null;
  let boundary;
  let pending = false;
  return {
    take(timeline) {
      if (boundary !== undefined) return;
      const { task, rows, head } = timeline;
      if (!opening) {
        firstVisit = !task.read_through;
        opening = {
          floor: keyOf(floorOf(task, rows)),
          ceiling: rows.reduce((mark, row) => latestTaskMark(mark, row.key), head),
          counters: { watched: task.watched, unread_count: task.unread_count },
          head,
        };
      }
      const ceiling = taskUnreadKey(opening.ceiling);
      const eligible = ceiling === null ? rows : rows.filter((row) => keyOf(row.key) <= ceiling);
      pending = needsEarlierRows({ ...timeline, task: opening.counters, rows: eligible, head: opening.head }, opening.floor);
      if (!pending) boundary = keyOf(eligible.find((row) => unreadAfter(row, opening.floor))?.key) || null;
    },
    first: () => firstVisit,
    boundary: () => boundary ?? null,
    pending: () => pending,
  };
}

export function taskReadingViewport(host) {
  const pane = host.getBoundingClientRect();
  const bar = host.querySelector("[data-task-comment-bar]")?.getBoundingClientRect();
  return {
    top: readingTop(host, pane.top),
    bottom: bar?.height ? Math.min(pane.bottom, bar.top) : pane.bottom,
  };
}

function readingTop(host, paneTop) {
  const header = (host.querySelector(".review-task-template .task-review-views") || host.querySelector(".task-page-head"))?.getBoundingClientRect();
  return Math.max(paneTop + host.clientTop, header?.bottom ?? paneTop);
}

const entries = (host) => Array.from(host.querySelectorAll(".task-timeline > .task-entry[data-key]"));

/** A line of grouped additions stands for several rows (core/subtaskAdditionGroups.js). */
const entryRowKeys = ({ dataset }) => dataset.rowKeys?.split(" ") ?? [dataset.key];

export function unreadJumpBelow(host, task, rows, markedThrough) {
  if (!task) return { first: null, count: 0 };
  const { bottom } = taskReadingViewport(host);
  const floor = keyOf(latestTaskMark(floorOf(task, rows), markedThrough));
  const unread = new Map(rows.filter((row) => unreadAfter(row, floor)).map((row) => [row.key, row.type]));
  const below = entries(host).filter((element) => entryRowKeys(element).some((key) => unread.has(key)) &&
    element.getClientRects().length && element.getBoundingClientRect().top >= bottom);
  const count = below.filter((element) => unread.get(element.dataset.key) === "comment").length;
  return { first: below[0] ?? null, count };
}

// The RPC stores a prefix. Preserve an unseen gap when a link or fast scroll
// takes the reader further down, and bridge it once those rows have been seen.
function observeRows(host, seen, reading) {
  const { top, bottom } = reading.viewport(host);
  for (const element of reading.entries(host)) {
    const box = element.getBoundingClientRect();
    if (box.height > 0 && box.bottom > top && box.bottom <= bottom + 1) reading.keysOf(element).forEach((key) => seen.add(key));
  }
}

/** How the task page is read: its timeline entries, under its header and
 *  above its comment bar. */
const PAGE_READING = Object.freeze({
  viewport: taskReadingViewport,
  entries,
  keysOf: entryRowKeys,
});

function seenThrough(rows, seen, { committed, read, floor }) {
  // The timeline is displayed by timestamp, but imported rows can have IDs
  // whose read order differs. Find the first unseen key in cursor order.
  let gap = null;
  for (const row of rows) {
    const key = keyOf(row.key);
    if (key <= committed) seen.delete(row.key);
    if (!seen.has(row.key) && unreadAfter(row, floor) && (gap === null || key < gap)) gap = key;
  }
  return rows.reduce((through, row) => {
    const key = keyOf(row.key);
    const withinPrefix = key > read && (gap === null || key < gap);
    return withinPrefix && seen.has(row.key) ? latestTaskMark(through, row.key) : through;
  }, null);
}

/** `reading` names another surface's rows (core/taskChat.js): where its
 *  reading area is, which elements are rows, and the row keys each stands for
 *  — a collapsed run of actions stands for all of them. */
export function createTaskViewportRead(host, reading = PAGE_READING) {
  const seen = new Set();
  return (timeline, markedThrough) => {
    const { task, rows } = timeline;
    const floor = keyOf(latestTaskMark(floorOf(task, rows), markedThrough));
    observeRows(host, seen, reading);
    // A first visit to an unwatched task can establish its mark from the
    // loaded window. Once a mark exists, keep any missing prefix unread.
    if ((task.watched || task.read_through) && needsEarlierRows(timeline, keyOf(floorOf(task, rows)))) return null;
    const read = keyOf(latestTaskMark(task.read_through, markedThrough));
    return seenThrough(rows, seen, { committed: keyOf(task.read_through), read, floor });
  };
}

const landingSpace = "--task-timeline-landing-space";
export const taskTimelineLandingSpace = (host) => parseFloat(host.style.getPropertyValue(landingSpace)) || 0;
export const clearTaskTimelineLanding = (host) => host.style.removeProperty(landingSpace);

export function taskTimelineLandingTop(host, element) {
  // The CSS scroll inset can lag behind the sticky header as it collapses.
  const shift = element.getBoundingClientRect().top - readingTop(host, host.getBoundingClientRect().top);
  // Stay on the visible side of the header when layout leaves a fractional
  // scroll offset and the browser rounds the scroll write to a whole pixel.
  const top = Math.max(0, Math.floor(host.scrollTop + shift));
  // A short final comment still needs to be able to meet the reading area's
  // top. Extra padding only supplies the scroll range for that landing.
  const maximum = host.scrollHeight - host.clientHeight;
  if (top > maximum) {
    // A landing can coincide with a change in the composer height. Reserve
    // enough range to survive that change in bottom clearance.
    const clearance = parseFloat(getComputedStyle(host).scrollPaddingBottom) || 0;
    host.style.setProperty(landingSpace, `${taskTimelineLandingSpace(host) + top - maximum + Math.ceil(clearance)}px`);
  }
  return top;
}
