// Every conversation badge reads the user's watch before its cached count.
// Older bridges omit watching; only an explicit false suppresses their unread.
// A snoozed conversation has no badge either until its snooze ends (#343).

import { snoozeActive } from "./snooze.js";

export const conversationIsWatched = (conversation) => conversation?.watched !== false;

/** Whether the user takes the conversation's messages. Below "messages" it adds
 *  nothing to any number (#422). A bridge without levels sends none. */
export const takesMessages = (conversation) => conversationIsWatched(conversation)
  && (conversation?.level ?? "messages") === "messages";

/** Whether news in the conversation may ask for the user's attention now. */
export const conversationSpeaksUp = (conversation) => takesMessages(conversation) && !snoozeActive(conversation);

// A display-only overlay. Keep the bridge's raw unread_count for history
// landing/read reports, and never serialize local reader presence to disk.
const READING_HERE = Symbol("readingHere");
export const withConversationReader = (conversation, reading) =>
  reading ? { ...conversation, [READING_HERE]: true } : conversation;

export function conversationUnreadCount(conversation) {
  if (!conversationSpeaksUp(conversation) || conversation?.[READING_HERE]) return 0;
  return Math.max(0, Number(conversation?.unread_count) || 0);
}

export const rosterUnreadCount = (agents = []) => agents.reduce(
  (total, agent) => total + conversationUnreadCount(agent), 0,
);

/** A populated roster is the authority; an older summary stands in when
 *  the bridge carries no agents. A bare unread flag may count as one for menus. */
export function conversationSummaryUnreadCount(row, flagFallback = false) {
  if (!conversationSpeaksUp(row)) return 0;
  if (Array.isArray(row?.agents) && row.agents.length) return rosterUnreadCount(row.agents);
  const count = conversationUnreadCount(row);
  return count || (flagFallback && row?.unread ? 1 : 0);
}
