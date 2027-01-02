// Exact read cursors for the Inbox's Mark all read (#1666).
//
// A list row knows how many messages are unread and when the last one came,
// never which message that was. So a cursor is taken only from what the cache
// has actually delivered: a chat's cached thread window, a task's cached
// detail. Bounds are prepared while the rows are on screen, so a click can
// freeze them synchronously; whatever the cache has not proven by then stays
// unread and is asked for, for the next try. Nothing here writes or sends.
//
// Painting a chat row warms its thread window. Painting a task row reads only
// the cache: a machine that reads task details lazily must not be asked for
// every unopened timeline on screen, so a task's detail is asked for when the
// reader clicks and not before.

import { matchesTaskRecord, timelineRows } from "./trackerTimeline.js";
import { latestTaskMark, taskUnreadKey, taskUnreadRules } from "./trackerUnread.js";

/** A finished conversation is never unread, whatever its count says. */
export const isBulkReadTarget = (row) => !row.done && !row.closed && row.unreadCount > 0;

const isTask = (row) => row.kind === "task";

const sameGeneration = (row, held) => row.threadGeneration == null || held.thread_generation_revision == null
  || row.threadGeneration === held.thread_generation_revision;

const holdsRowThread = (row, held) => held.thread_id === row.threadId
  && !(held.retired_thread_ids || []).includes(row.threadId) && sameGeneration(row, held);

/** The last sequence the cached window delivered, for the row's own thread. */
export function chatBound(row, held) {
  const through = Number(held?.deliveredSequence);
  if (!row.entityId || !row.threadId || !Number.isSafeInteger(through) || through <= 0) return null;
  if (held.catchingUpThrough > through || !holdsRowThread(row, held)) return null;
  return { kind: "chat", key: row.key, deviceId: row.deviceId, entityId: row.entityId, agentId: row.agentId,
    threadId: row.threadId, through };
}

const olderThanListed = (row, detail) => Number.isFinite(row.updatedMs)
  && !(Date.parse(detail.task.updated_at || "") >= row.updatedMs);

const newestEligible = (timeline) => timelineRows(timeline)
  .filter((entry) => taskUnreadRules.eligible(entry) && taskUnreadRules.key(entry) !== null)
  .reduce((mark, entry) => latestTaskMark(mark, entry.key), null);

/** The bridge's whole-timeline cursor; a complete legacy detail names its own. */
function taskHead(detail) {
  if (detail.timeline_read_through != null) {
    return taskUnreadKey(detail.timeline_read_through) === null ? null : detail.timeline_read_through;
  }
  const complete = detail.has_more !== true && Array.isArray(detail.timeline);
  return complete ? newestEligible(detail.timeline) : null;
}

/** The newest timeline entry the cached detail has proven, unless the list
 *  has since seen the task change. */
export function taskBound(row, detail) {
  if (!matchesTaskRecord(detail, row) || detail.stale === true || olderThanListed(row, detail)) return null;
  const through = taskHead(detail);
  if (!through) return null;
  return { kind: "task", key: row.key, deviceId: row.deviceId, projectId: row.projectId, taskId: row.taskId, through };
}

const signatureOf = (row) => JSON.stringify(isTask(row)
  ? [row.deviceId, row.projectId, row.taskId, row.unreadCount, row.updatedMs, row.lastMessageMs]
  : [row.deviceId, row.entityId, row.agentId, row.threadId, row.threadGeneration, row.unreadCount, row.lastMessageMs]);

/**
 * Bounds for the unread rows on screen. `loadChat(row)` and `loadTask(row)`
 * read the cache; `refreshChat(row)` and `refreshTask(row)` ask the row's
 * machine to bring that cache up to date. All four are asynchronous and may
 * fail; a failure only leaves the row unproven.
 */
export function createInboxReadBounds({ loadChat, loadTask, refreshChat, refreshTask, warmChat = refreshChat, watchChat }) {
  const held = new Map(); // row key -> { signature, bound }
  const sources = {
    chat: { bound: async (row) => chatBound(row, await loadChat(row)), refresh: refreshChat, warm: warmChat, watch: watchChat },
    task: { bound: async (row) => taskBound(row, await loadTask(row)), refresh: refreshTask },
  };
  const sourceOf = (row) => isTask(row) ? sources.task : sources.chat;
  const quietly = (work) => Promise.resolve().then(work).catch(() => null);

  /** `demanded` asks the machine first; a paint asks only a source that warms. */
  async function prove(row, entry, { demanded = false } = {}) {
    const source = sourceOf(row);
    const wanted = () => held.get(row.key) === entry && !entry.bound;
    const ask = () => quietly(() => source.refresh(row));
    const read = async () => {
      const bound = await quietly(() => source.bound(row));
      if (!bound || !wanted()) return;
      entry.bound = bound;
      entry.stop?.();
      entry.stop = null;
    };
    // The sync owner may be a different tab. Listen before reading to cover
    // a commit between the initial miss and the background request.
    entry.stop = source.watch?.(row, read);
    if (demanded) await ask();
    await read();
    if (wanted() && !demanded && source.warm) {
      await quietly(() => source.warm(row, wanted));
      if (wanted()) await read();
    }
  }

  function drop(key) {
    held.get(key)?.stop?.();
    held.delete(key);
  }

  function entryFor(row) {
    const signature = signatureOf(row);
    const known = held.get(row.key);
    if (known?.signature === signature) return null;
    drop(row.key);
    const entry = { signature, bound: null };
    held.set(row.key, entry);
    return entry;
  }

  /** Start proving every unread row whose list state changed; drop the rest. */
  function prepare(rows) {
    const targets = rows.filter(isBulkReadTarget);
    const keys = new Set(targets.map((row) => row.key));
    for (const key of held.keys()) if (!keys.has(key)) drop(key);
    for (const row of targets) {
      const entry = entryFor(row);
      if (entry) void prove(row, entry);
    }
  }

  const provenFor = (row) => {
    const entry = held.get(row.key);
    return entry?.signature === signatureOf(row) ? entry.bound : null;
  };

  /** Synchronous: what is proven for exactly these rows at this moment. */
  function freeze(rows) {
    const ready = [];
    const unproven = [];
    for (const row of rows) {
      const bound = provenFor(row);
      if (bound) ready.push({ row, bound });
      else unproven.push(row);
    }
    return { ready, unproven };
  }

  /** Ask each row's machine again, for a later attempt. */
  function refresh(rows) {
    return Promise.all(rows.map((row) => {
      drop(row.key);
      const entry = { signature: signatureOf(row), bound: null };
      held.set(row.key, entry);
      return prove(row, entry, { demanded: true });
    }));
  }

  return { prepare, freeze, refresh };
}
