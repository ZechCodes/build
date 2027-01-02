// The current cursor certifies a connected history window. Cursor renewal can
// keep displaying an older window while paging confirms the rows and fills gaps.
import { preserveCommentReads } from "./commentReadCache.js";
import { cachedTaskComments, copyCommentSecrets } from "./taskSecretCoverage.js";
import { changedSince } from "./trackerModel.js";
import { latestTaskMark, taskUnreadKey } from "./trackerUnread.js";

const fields = ["timeline", "has_more", "next_cursor", "timeline_read_through", "timeline_incarnation", "timeline_identities", "timeline_anchor_pages", "timeline_legacy_complete", "timeline_ask_resolution", "timeline_history_basis", "timeline_retained_before"];
export const taskTimelineFields = (record) => Object.fromEntries(fields
  .filter((field) => Object.hasOwn(record || {}, field)).map((field) => [field, record[field]]));
export const timelineNeedsCounters = (detail) => detail?.stale === true || detail?.has_more === true
  || !Array.isArray(detail?.timeline);
const sameGeneration = (held, incoming) => !held?.timeline_incarnation || !incoming?.timeline_incarnation
  || held.timeline_incarnation === incoming.timeline_incarnation;
const rowKey = (row) => `${row?.type}:${row?.id}`;
export const taskTimelineOrderKey = (row) => `${row.created_at || row.at || ""}\0${row.id}\0${row.type}`;
const historyOffset = (held, row) => row?.id ? (held?.timeline || []).findIndex((entry) => rowKey(entry) === rowKey(row)) : -1;
const canPrependHeld = (held, incoming) => held.has_more !== true || (Object.hasOwn(held, "next_cursor")
  && held.timeline_incarnation === incoming.timeline_incarnation);

const taskAskCoverage = (record) => Object.hasOwn(record || {}, "timeline_ask_resolution")
  || typeof record?.task?.has_pending_asks === "boolean";

// Undefined is a legacy window. Null is a capable window before any ask
// resolved. This marker certifies the history and can lag an action's header.
export function timelineAskResolution(record) {
  if (Object.hasOwn(record || {}, "timeline_ask_resolution")) return record.timeline_ask_resolution;
  return taskAskCoverage(record) ? record.task.ask_resolution ?? null : undefined;
}

const hasPendingAsk = (row) => row?.ask_pending === true;
const hasMention = (row) => row?.type === "comment" && row.mentions_user === true;

function clearAskFlags(timeline, commentId) {
  if (!timeline?.some((row) => hasPendingAsk(row) && (!commentId || row.id === commentId))) return timeline;
  return timeline.map((row) => {
    if (!hasPendingAsk(row) || (commentId && row.id !== commentId)) return row;
    const { ask_pending: _pending, ...rest } = row;
    return rest;
  });
}

export function clearTimelineAsks(held, commentId) {
  const timeline = clearAskFlags(held.timeline, commentId);
  const anchors = Object.entries(held.timeline_anchor_pages || {}).map(([id, page]) => {
    const rows = clearAskFlags(page.timeline, commentId);
    return [id, rows === page.timeline ? page : { ...page, timeline: rows }];
  });
  return { ...held, timeline, ...(anchors.length ? { timeline_anchor_pages: Object.fromEntries(anchors) } : {}) };
}

function askCompatibleHistory(held, incoming) {
  if (!held || sameTimelineAskCoverage(held, incoming)) return held;
  if (incoming.task?.has_pending_asks !== true) return clearTimelineAsks(held);
  const possiblyPending = taskAskCoverage(held) ? hasPendingAsk : hasMention;
  const offset = historyOffset(held, incoming.timeline?.[0]);
  const suspectPrefix = offset > 0 && held.timeline.slice(0, offset).some(possiblyPending);
  const anchors = Object.entries(held.timeline_anchor_pages || {}).filter(([, page]) => !page.timeline?.some(possiblyPending));
  return { ...held, timeline: suspectPrefix ? [] : held.timeline,
    timeline_anchor_pages: Object.fromEntries(anchors) };
}

export const sameTimelineAskCoverage = (held, incoming) => timelineAskResolution(held) === timelineAskResolution(incoming);

// A new v2 head certifies a different snapshot. Keep visible rows from the
// overlapping window, but walk the new snapshot before calling it complete.
const samePagingBasis = (next, held) => !next.timeline_history_basis
  || next.timeline_history_basis === held.timeline_history_basis;
const canInheritCursor = (next, held) => !next.timeline_retained_before && samePagingBasis(next, held)
  && !(held.has_more === true && held.next_cursor === null);
const needsVisibleHistory = (next, held, renew) => renew
  || (held?.timeline_retained_before && !samePagingBasis(next, held));

function retainHistoryCursor(next, held) {
  if (!canInheritCursor(next, held)) return;
  if (held.timeline_history_basis) next.timeline_history_basis = held.timeline_history_basis;
  if (held.timeline_retained_before) next.timeline_retained_before = held.timeline_retained_before;
  next.has_more = held.has_more === true;
  if (held.timeline_legacy_complete && !Object.hasOwn(next, "next_cursor")) next.timeline_legacy_complete = true;
  if (Object.hasOwn(held, "next_cursor") || Object.hasOwn(next, "next_cursor")) next.next_cursor = held.next_cursor || null;
}

function prependHeldPrefix(next, held, offset, inheritCursor = true) {
  // Older scoped heads have no continuation. Only a complete legacy history
  // or a paged window from this incarnation can extend the arriving page.
  if (!canPrependHeld(held, next)) return;
  next.timeline = [...held.timeline.slice(0, offset), ...copyCommentSecrets(next.timeline, held.timeline)];
  if (inheritCursor) retainHistoryCursor(next, held);
  next.timeline_identities = { ...held.task?.identities, ...held.timeline_identities, ...next.task?.identities, ...next.timeline_identities };
}

export function attachTaskTimelineAnchors(next, anchors, { inheritCursor = true } = {}) {
  delete next.timeline_anchor_pages;
  if (!anchors || next.has_more === false) return next;
  const pages = Object.values(anchors);
  // There are at most four sections. Joining one can expose another overlap.
  for (let pass = 0; pass < pages.length; pass += 1) {
    for (const page of pages) {
      const offset = historyOffset(page, next.timeline[0]);
      if (offset >= 0) prependHeldPrefix(next, page, offset, inheritCursor);
    }
  }
  const pending = Object.entries(anchors).filter(([anchor]) => !next.timeline.some((row) => row.id === anchor));
  if (pending.length && next.has_more) next.timeline_anchor_pages = Object.fromEntries(pending);
  return next;
}

export function mergeTaskTimeline(held, incoming, { renew = false } = {}) {
  const next = { ...incoming, timeline: incoming.timeline || [] };
  if (taskAskCoverage(incoming)) next.timeline_ask_resolution = timelineAskResolution(incoming);
  if (!sameGeneration(held, incoming)) return next;
  const cached = cachedTaskComments(held);
  next.timeline = preserveCommentReads(copyCommentSecrets(next.timeline, cached), cached);
  if (incoming.has_more !== true) return next;
  if (needsVisibleHistory(next, held, renew)) return retainVisibleHistory(next, held);
  const compatible = askCompatibleHistory(held, incoming);
  const offset = historyOffset(compatible, next.timeline[0]);
  if (offset >= 0) prependHeldPrefix(next, compatible, offset);
  return attachTaskTimelineAnchors(next, compatible?.timeline_anchor_pages);
}

function retainVisibleHistory(next, held) {
  if (!held?.timeline?.length || !next.timeline.length) return next;
  const visible = sameTimelineAskCoverage(held, next) ? held : clearTimelineAsks(held);
  const boundary = taskTimelineOrderKey(next.timeline[0]);
  const length = next.timeline.length;
  const fresh = new Set(next.timeline.map(rowKey));
  const prefix = visible.timeline.filter((row) => taskTimelineOrderKey(row) < boundary && !fresh.has(rowKey(row)));
  if (prefix.length) {
    next.timeline = [...prefix, ...next.timeline];
    next.timeline_identities = { ...held.task?.identities, ...held.timeline_identities, ...next.timeline_identities };
  }
  attachTaskTimelineAnchors(next, visible.timeline_anchor_pages, { inheritCursor: false });
  if (next.timeline.length > length) next.timeline_retained_before = boundary;
  return next;
}

/** Counters come from complete server facts, never the size of a head page. */
export function timelineCounterTask(task, detail) {
  const held = detail?.task;
  if (!held || detail.stale === true || changedSince(task, detail)) return task;
  const newest = latestTaskMark(task?.read_through, held.read_through);
  return newest && newest === task?.read_through && newest !== held.read_through ? task : held;
}

/** The newest entry this browser knows the task has. */
export const newestTimelineMark = (detail) => (detail?.timeline || [])
  .reduce((mark, row) => latestTaskMark(mark, row.id), latestTaskMark(null, detail?.timeline_read_through));

function timelineReadFloor(task, detail) {
  const read = latestTaskMark(task?.read_through, detail?.task?.read_through);
  const baseline = latestTaskMark(task?.watch_started_after, detail?.task?.watch_started_after);
  return taskUnreadKey(latestTaskMark(read, baseline));
}

export function timelineWasRead(task, detail) {
  if (detail?.stale === true || changedSince(task, detail)) return false;
  const head = taskUnreadKey(detail?.timeline_read_through);
  const floor = timelineReadFloor(task, detail);
  return head !== null && floor !== null && floor >= head;
}

export function partialTimelineCount(task, detail, field) {
  if (timelineWasRead(task, detail)) return 0;
  const value = timelineCounterTask(task, detail)?.[field];
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}
