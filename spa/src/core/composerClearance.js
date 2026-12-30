import { isAtBottom, readerIsMoving, writeScrollTop } from "./paintKeepingPlace.js";

const COMPOSER_CLEARANCE_PROPERTY = "--rail-composer-clearance";
const SHORT_PHONE_CHAT_HEIGHT = 300;

/** Reserve a floating composer's height without moving someone reading back. */
export function mountComposerClearance(panel) {
  const scroller = panel?.querySelector("#rail-body");
  const footer = panel?.querySelector("#rail-footer");
  if (!scroller || !footer) return () => {};
  let viewportHeight = scroller.clientHeight;
  let clearance;

  const sync = () => {
    const previousHeight = viewportHeight;
    viewportHeight = scroller.clientHeight;
    const nextClearance = footer.getBoundingClientRect().height;
    const phone = scroller.ownerDocument.body.hasAttribute("data-phone-panel");
    const phoneResized = phone && previousHeight !== viewportHeight;
    scroller.toggleAttribute("data-short-phone-chat", phone && viewportHeight < SHORT_PHONE_CHAT_HEIGHT);
    if (!phoneResized && nextClearance === clearance) return;
    // The phone's keyboard or half-height console can shorten the scrollport
    // while the composer stays the same height. Read the old lower edge first.
    const before = { scrollHeight: scroller.scrollHeight, scrollTop: scroller.scrollTop,
      clientHeight: phoneResized ? previousHeight : viewportHeight };
    clearance = nextClearance;
    scroller.style.setProperty(COMPOSER_CLEARANCE_PROPERTY, `${clearance}px`);
    // A reader in history is left exactly where they are: the clearance grows
    // under the list, not above their place. One at the bottom follows it —
    // unless the list is moving under them, when a write would only stop it.
    if (isAtBottom(before) && !readerIsMoving(scroller)) writeScrollTop(scroller, scroller.scrollHeight);
  };
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(sync) : null;
  sync();
  observer?.observe(footer);
  observer?.observe(scroller);
  return () => {
    observer?.disconnect();
    scroller.style.removeProperty(COMPOSER_CLEARANCE_PROPERTY);
    scroller.removeAttribute("data-short-phone-chat");
  };
}
