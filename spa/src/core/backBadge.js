// The chat's Back control as an unread badge (#303): a chevron while nothing
// is unread, else a bubble with how many agents and tasks have unread messages.
// An open question or update anywhere shows "?" or "!" before any number (#422).
//
// The two arms of the chevron are what grow into the bubble
// (styles/backBadge.css), so one shape becomes the other and a change half way
// turns round from where it stands. A count change writes onto the standing
// button; a header built later is drawn with the current count and does not
// play the change again.

import { setAttr, setData } from "../dom.js";
import { bubbleOf, hasAlerts } from "./attentionBubble.js";
import { subscribeUnreadConversations, unreadConversations } from "./inboxAttention.js";

const LARGEST_SHOWN = 99;
const BADGE = "back-badge";
const ARM = "back-badge-arm";
const NUMBER = "back-badge-number";

const unreadFace = (count) => (count > 0 ? {
  kind: "unread", mark: String(Math.min(count, LARGEST_SHOWN)), label: `${count} unread conversation${count === 1 ? "" : "s"}`,
} : { kind: "", mark: "", label: "" });
const faceOf = (count, alerts) => (hasAlerts(alerts) ? bubbleOf(alerts) : unreadFace(count));
const backLabel = ({ label }) => ["Back to Inbox", label].filter(Boolean).join(", ");

/** A Back button showing the current count. */
export function backButtonHtml(className, attributes) {
  const { count, alerts } = unreadConversations();
  const face = faceOf(count, alerts);
  const label = backLabel(face);
  return `<button type="button" class="${className}" ${attributes} aria-label="${label}" title="${label}"><span class="${BADGE}" data-digits="${face.mark.length}" data-says="${face.kind}" aria-hidden="true"><span class="${ARM}"></span><span class="${ARM}"></span><span class="${NUMBER}">${face.mark}</span></span></button>`;
}

function paintBadge(badge, face) {
  const button = badge.closest("button");
  const label = backLabel(face);
  setAttr(button, "aria-label", label);
  setAttr(button, "title", label);
  setData(badge, "digits", face.mark.length);
  setData(badge, "says", face.kind);
  // At zero the last number stays, to fade inside the bubble as it closes.
  const text = badge.querySelector(`.${NUMBER}`);
  if (face.mark && text.textContent !== face.mark) text.textContent = face.mark;
}

/** Bring every Back button under `root` to `count`, or to the open alerts before it. */
export function paintBackBadges(root, count, alerts) {
  const face = faceOf(count, alerts);
  for (const badge of root.querySelectorAll(`.${BADGE}`)) paintBadge(badge, face);
}

/** Keep the Back buttons under `root` current. Returns the way out. */
export const followBackBadges = (root) =>
  subscribeUnreadConversations((count, alerts) => paintBackBadges(root, count, alerts));
