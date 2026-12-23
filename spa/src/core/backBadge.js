// The chat's Back control as an unread badge (#303): a chevron while nothing
// is unread, else a bubble with how many agents and tasks have unread messages.
//
// The two arms of the chevron are what grow into the bubble
// (styles/backBadge.css), so one shape becomes the other and a change half way
// turns round from where it stands. A count change writes onto the standing
// button; a header built later is drawn with the current count and does not
// play the change again.

import { setAttr, setData } from "../dom.js";
import { subscribeUnreadConversations, unreadConversations } from "./inboxAttention.js";

const LARGEST_SHOWN = 99;
const BADGE = "back-badge";
const ARM = "back-badge-arm";
const NUMBER = "back-badge-number";

const shownNumber = (count) => (count > 0 ? String(Math.min(count, LARGEST_SHOWN)) : "");
const backLabel = (count) =>
  `Back to Inbox${count > 0 ? `, ${count} unread conversation${count === 1 ? "" : "s"}` : ""}`;

/** A Back button showing the current count. */
export function backButtonHtml(className, attributes) {
  const count = unreadConversations();
  const label = backLabel(count);
  const number = shownNumber(count);
  return `<button type="button" class="${className}" ${attributes} aria-label="${label}" title="${label}"><span class="${BADGE}" data-digits="${number.length}" aria-hidden="true"><span class="${ARM}"></span><span class="${ARM}"></span><span class="${NUMBER}">${number}</span></span></button>`;
}

function paintBadge(badge, count) {
  const button = badge.closest("button");
  const label = backLabel(count);
  const number = shownNumber(count);
  setAttr(button, "aria-label", label);
  setAttr(button, "title", label);
  setData(badge, "digits", number.length);
  // At zero the last number stays, to fade inside the bubble as it closes.
  const text = badge.querySelector(`.${NUMBER}`);
  if (number && text.textContent !== number) text.textContent = number;
}

/** Bring every Back button under `root` to `count`. */
export function paintBackBadges(root, count) {
  for (const badge of root.querySelectorAll(`.${BADGE}`)) paintBadge(badge, count);
}

/** Keep the Back buttons under `root` current. Returns the way out. */
export const followBackBadges = (root) =>
  subscribeUnreadConversations((count) => paintBackBadges(root, count));
