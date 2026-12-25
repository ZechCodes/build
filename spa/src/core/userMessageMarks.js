// Where every message the reader sent is in a conversation, held or not (#462).
//
// The bridge lists them (`thread.user_messages`), the conversation's cache
// record keeps the list as `userMarks`, and the chat draws its markers from
// the record. `through` is the sequence the list was read up to. The window
// answers for everything from its own first item on, so the list is only owed
// for what lies between `through` and that item: a message sent or received
// later needs no second read.
import { differentThreadGeneration, threadGenerationParam } from "./threadGeneration.js";
import { mergeCachedAtomically } from "./localCache.js";
import { isDismissedPost, isProvisionalItem } from "./thread.js";
import { trimThreadHistory } from "./threadRetention.js";

export const USER_MARKS_PER_PAGE = 500;
/** How long a failed read waits before a repaint may ask again. */
export const USER_MARKS_RETRY_MS = 10_000;

const sequenceOf = (item) => Number(item?.data?.sequence || 0);
const markSequences = (items) => new Set((items || []).filter(isDismissedPost).map(sequenceOf));

/** The first sequence the held window answers for, or 0 while it holds
 *  nothing off the wire. */
export const heldFrom = (window) =>
  sequenceOf(window?.items?.find((item) => !isProvisionalItem(item) && !isDismissedPost(item)));

const readThrough = (window) => Number(window?.userMarks?.through || 0);

/** Whether there are messages above the window the list does not cover. */
export const owesUserMarks = (window) =>
  Boolean(window?.olderItemsRemain) && heldFrom(window) - 1 > readThrough(window);

/** The reader's messages above everything the window holds, oldest first. */
export function userMarksAbove(window) {
  const floor = heldFrom(window);
  if (!floor || !window.userMarks) return [];
  const dismissed = markSequences(window.items);
  return window.userMarks.messages.filter(({ sequence }) => sequence < floor && !dismissed.has(sequence));
}

export const userMarksSignature = (window) => {
  const marks = window?.userMarks;
  return marks ? `${marks.messages.length}:${marks.messages.at(-1)?.sequence ?? 0}:${marks.through}` : "";
};

/** `window` without the marks of messages this page says were dismissed: the
 *  same window where it says nothing about any of them. */
export function withoutDismissedMarks(window, page) {
  const marks = window?.userMarks;
  if (!marks) return window;
  const dismissed = markSequences([...(page.items || []), ...(page.dismissed_items || [])]);
  const messages = marks.messages.filter(({ sequence }) => !dismissed.has(sequence));
  return messages.length === marks.messages.length ? window : { ...window, userMarks: { ...marks, messages } };
}

/** The record with what one read found, or null where the read no longer
 *  belongs to it. */
export function withReadMarks(window, { after, through, messages, threadId, historyStart }) {
  const page = { thread_id: threadId, history_start_sequence: historyStart };
  if (!window || differentThreadGeneration(window, page) || readThrough(window) < after) return null;
  const known = (window.userMarks?.messages || []).filter(({ sequence }) => sequence <= after);
  return trimThreadHistory({
    ...window, userMarks: { messages: [...known, ...messages], through: Math.max(through, readThrough(window)) },
  }, page);
}

async function readMarksAfter(after, { call, entityId, agentId, threadId, active }) {
  const messages = [];
  let page = { through_sequence: after, has_more: true };
  while (page.has_more) {
    const from = page.through_sequence;
    page = await call("thread.user_messages", {
      entity_id: entityId, ...(agentId ? { agent_id: agentId } : {}), ...threadGenerationParam(threadId),
      after_sequence: from, limit: USER_MARKS_PER_PAGE,
    });
    if (!active()) return null;
    if (page.has_more && page.through_sequence <= from) throw new Error("The message list did not move forward.");
    messages.push(...page.messages.map(({ sequence, created_at }) => ({ sequence, created_at })));
  }
  return { after, messages, through: page.through_sequence, threadId: page.thread_id, historyStart: page.history_start_sequence };
}

/** Reads the list into the record when it is owed: one read at a time for a
 *  conversation, written once it is whole so the markers all appear together. */
export function createUserMarksReader({ now = Date.now } = {}) {
  const reading = new Set();
  const failedAt = new Map();
  const waits = (key) => reading.has(key) || now() - (failedAt.get(key) ?? -Infinity) < USER_MARKS_RETRY_MS;

  return async function readOwedMarks({ window, address, ...request }) {
    if (!address || !owesUserMarks(window)) return;
    const threadId = request.threadId || window.thread_id;
    const key = JSON.stringify([address, threadId ?? ""]);
    if (waits(key)) return;
    reading.add(key);
    try {
      const found = await readMarksAfter(readThrough(window), { ...request, threadId });
      if (found) await mergeCachedAtomically(address, (held) => request.active() ? withReadMarks(held, found) : null);
      failedAt.delete(key);
    } catch {
      failedAt.set(key, now());
    } finally {
      reading.delete(key);
    }
  };
}
