// The inbox view owns the meaning of its counts; whoever shows one owns how it
// appears. These small channels keep those two jobs separate without making a
// reader inspect painted rows.

function createCountChannel() {
  let count = 0;
  const subscribers = new Set();
  return {
    current: () => count,
    publish(next) {
      count = Math.max(0, Math.floor(Number(next) || 0));
      subscribers.forEach((subscriber) => subscriber(count));
    },
    subscribe(subscriber) {
      subscribers.add(subscriber);
      subscriber(count);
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
