// The chat's Back control (#303). Its standing chevron arms grow into the
// background of the shared pill. The number here counts unread conversations,
// capped visually at 99 even next to an open question or update.

import { setAttr, setData } from "../dom.js";
import { bubbleHtml, bubbleOf, paintBubble } from "./attentionBubble.js";
import { subscribeUnreadConversations, unreadConversations } from "./inboxAttention.js";

const BADGE = "back-badge";
const ARM = "back-badge-arm";
const PILL = {
  className: "back-badge-number", keepClass: true, compact: "99",
  unreadLabel: (count) => `${count} unread conversation${count === 1 ? "" : "s"}`,
};

const backLabel = (face) => ["Back to Inbox", face?.label].filter(Boolean).join(", ");
const digits = (face) => face ? face.number.length + Number(face.kind !== "unread") : 0;

/** A Back button showing the current count. */
export function backButtonHtml(className, attributes) {
  const { count, alerts } = unreadConversations();
  const counts = { ...alerts, unread: count };
  const face = bubbleOf(counts, PILL);
  const label = backLabel(face);
  const pill = bubbleHtml(counts, { ...PILL, key: `back:${className}:${attributes}` });
  return `<button type="button" class="${className}" ${attributes} aria-label="${label}" title="${label}"><span class="${BADGE}" data-digits="${digits(face)}" data-says="${face?.kind || ""}" aria-hidden="true"><span class="${ARM}"></span><span class="${ARM}"></span>${pill}</span></button>`;
}

function paintBadge(badge, counts) {
  const button = badge.closest("button");
  const face = paintBubble(badge.querySelector(`.${PILL.className}`), counts, PILL);
  const label = backLabel(face);
  setAttr(button, "aria-label", label);
  setAttr(button, "title", label);
  setData(badge, "digits", digits(face));
  setData(badge, "says", face?.kind || "");
}

/** Bring every Back button under `root` to the current count and open alerts. */
export function paintBackBadges(root, count, alerts) {
  const counts = { ...alerts, unread: count };
  for (const badge of root.querySelectorAll(`.${BADGE}`)) paintBadge(badge, counts);
}

/** Keep the Back buttons under `root` current. Returns the way out. */
export const followBackBadges = (root) =>
  subscribeUnreadConversations((count, alerts) => paintBackBadges(root, count, alerts));
