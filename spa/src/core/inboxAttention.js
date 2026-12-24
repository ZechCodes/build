// The inbox view owns the meaning of its counts; whoever shows one owns how it
// appears. These small channels keep those two jobs separate without making a
// reader inspect painted rows. Beside its number each says the open alerts of
// every device, because "?" and "!" stand before a number (core/attentionBubble.js).

import { NO_ALERTS } from "./attentionBubble.js";

function createCountChannel() {
  let count = 0;
  let alerts = NO_ALERTS;
  const subscribers = new Set();
  return {
    current: () => ({ count, alerts }),
    publish(next, openAlerts = NO_ALERTS) {
      alerts = openAlerts;
      count = Math.max(0, Math.floor(Number(next) || 0));
      subscribers.forEach((subscriber) => subscriber(count, alerts));
    },
    subscribe(subscriber) {
      subscribers.add(subscriber);
      subscriber(count, alerts);
      return () => subscribers.delete(subscriber);
    },
  };
}

/** Unread messages, shown on the shell's Inbox opener while the rail is away. */
export const { publish: publishInboxAttentionCount, subscribe: subscribeInboxAttentionCount } = createCountChannel();

/** Agents and tasks with unread messages, each once (core/backBadge.js). */
export const {
  publish: publishUnreadConversations, subscribe: subscribeUnreadConversations, current: unreadConversations,
} = createCountChannel();
