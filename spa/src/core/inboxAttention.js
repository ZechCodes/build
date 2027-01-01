// The Inbox view publishes waiting entries and the distinct alerts on those
// entries. The Inbox and Back buttons decide how to display them.

import { NO_ALERTS } from "./attentionBubble.js";

let count = 0;
let alerts = NO_ALERTS;
const subscribers = new Set();

export const unreadConversations = () => ({ count, alerts });

export function publishUnreadConversations(next, openAlerts = NO_ALERTS) {
  alerts = openAlerts;
  count = Math.max(0, Math.floor(Number(next) || 0));
  subscribers.forEach((subscriber) => subscriber(count, alerts));
}

export function subscribeUnreadConversations(subscriber) {
  subscribers.add(subscriber);
  subscriber(count, alerts);
  return () => subscribers.delete(subscriber);
}
