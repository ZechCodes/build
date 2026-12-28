// The chat's Back control (#303). Its standing chevron arms grow into the
// background of the shared pill. The number here counts unread conversations,
// capped visually at 99. Open alerts set the colour and add to the label.

import { setAttr, setData } from "../dom.js";
import { bubbleHtml, bubbleOf, paintBubble } from "./attentionBubble.js";
import { subscribeUnreadConversations, unreadConversations } from "./inboxAttention.js";

const BADGE = "back-badge";
const ARM = "back-badge-arm";
const PILL = {
  className: "back-badge-number", keepClass: true, compact: "99",
  unreadLabel: (count) => `${count} unread conversation${count === 1 ? "" : "s"}`,
};

// The shared pill animates only the digits. A change of alert with the same
// count leaves the number still while the chevron arms change colour.
function backFace(count, alerts = {}) {
  const counts = { unread: count };
  const face = bubbleOf(counts, PILL);
  if (!face) return { counts, label: "Back to Inbox", digits: 0, kind: "" };
  const alert = bubbleOf(alerts);
  const label = ["Back to Inbox", face.label, alert?.label].filter(Boolean).join(", ");
  return { counts, label, digits: face.number.length, kind: alert?.kind || face.kind };
}

/** A Back button showing the current count. */
export function backButtonHtml(className, attributes) {
  const { count, alerts } = unreadConversations();
  const { counts, label, digits, kind } = backFace(count, alerts);
  const pill = bubbleHtml(counts, { ...PILL, key: `back:${className}:${attributes}` });
  return `<button type="button" class="${className}" ${attributes} aria-label="${label}" title="${label}"><span class="${BADGE}" data-digits="${digits}" data-says="${kind}" aria-hidden="true"><span class="${ARM}"></span><span class="${ARM}"></span>${pill}</span></button>`;
}

function paintBadge(badge, { counts, label, digits, kind }) {
  const button = badge.closest("button");
  paintBubble(badge.querySelector(`.${PILL.className}`), counts, PILL);
  setAttr(button, "aria-label", label);
  setAttr(button, "title", label);
  setData(badge, "digits", digits);
  setData(badge, "says", kind);
}

/** Bring every Back button under `root` to the current count and open alerts. */
export function paintBackBadges(root, count, alerts) {
  const face = backFace(count, alerts);
  for (const badge of root.querySelectorAll(`.${BADGE}`)) paintBadge(badge, face);
}

/** Keep the Back buttons under `root` current. Returns the way out. */
export const followBackBadges = (root) =>
  subscribeUnreadConversations((count, alerts) => paintBackBadges(root, count, alerts));
