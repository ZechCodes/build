// A panel over the top of the Inbox: the full width of the list, below its
// header and above its rows. It is laid over them, so opening it moves nothing
// and leaves the list where it was scrolled to.
//
// Its button opens and closes it, and so does resting the mouse on the button
// (core/hoverOpen.js). It is not modal: the list stays in reach, and a press
// outside or Escape puts it away.

import { openOnHover } from "./hoverOpen.js";
import { inboxMotion } from "./inboxMotion.js";
import { keepFocusOnMenuBackground, keepMenuFocus } from "./menuButtonFocus.js";
import { claimSurface, releaseSurface, typingIn } from "./openSurface.js";

const EDGE = 8;

/** The room below the panel's top, inside the Inbox and above a keyboard. */
function roomBelow(element) {
  const view = element.ownerDocument.defaultView;
  const seen = view.visualViewport;
  const windowEnd = (seen?.offsetTop || 0) + (seen?.height || view.innerHeight);
  const inboxEnd = element.closest("#inbox-rail")?.getBoundingClientRect().bottom || windowEnd;
  return Math.min(windowEnd, inboxEnd) - element.getBoundingClientRect().top - EDGE;
}

/**
 * `focusTarget()` is what a click hands the focus to. `focusOnHover` lets a
 * hover do the same, unless the reader is typing somewhere. `onOpen` and
 * `onClose` follow the panel.
 *
 * The caller puts `element` in the header row, which it hangs from.
 */
export function createInboxPanel({ button, label, className, focusTarget, focusOnHover = false, onOpen = null, onClose = null }) {
  const page = button.ownerDocument;
  const view = page.defaultView;
  const panel = page.createElement("div");
  panel.className = `inbox-panel ${className}`;
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", label);
  panel.hidden = true;
  let origin = null;
  const surface = { element: () => panel, close: () => close({ returnFocus: false }) };
  const isOpen = () => !panel.hidden;
  const contains = (node) => panel.contains(node) || button.contains(node);
  const fit = () => panel.style.setProperty("--inbox-panel-room", `${Math.max(120, roomBelow(panel))}px`);
  const engage = () => focusTarget()?.focus({ preventScroll: true });

  const onOutsidePress = (event) => {
    if (!contains(event.target)) surface.close();
  };
  // WebKit can Tab out of the document with no relatedTarget. Check where
  // Tab landed after its default action, without treating every blur as exit.
  const afterTab = () => {
    if (isOpen() && !contains(page.activeElement)) surface.close();
  };
  const onOuterKey = (event) => {
    if (event.key === "Tab" && contains(event.target)) view.setTimeout(afterTab, 0);
    // Focus elsewhere: the panel a hover opened over somebody's typing.
    if (event.key !== "Escape" || event.isComposing || panel.contains(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    close({ returnFocus: button === page.activeElement });
  };
  // Focus inside: a list open within the panel takes the first Escape.
  const onInnerKey = (event) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    // An input method's Escape drops what is being composed, not the panel.
    if (!event.defaultPrevented && !event.isComposing) close();
  };
  const onFocusOut = (event) => {
    if (isOpen() && event.relatedTarget && !contains(event.relatedTarget)) surface.close();
  };

  function follow(change) {
    panel[change]("pointerdown", keepFocusOnMenuBackground);
    panel[change]("mousedown", keepMenuFocus);
    button[change]("mousedown", keepMenuFocus);
    page[change]("pointerdown", onOutsidePress, true);
    page[change]("keydown", onOuterKey, true);
    view[change]("resize", fit);
    view.visualViewport?.[change]("resize", fit);
    view.visualViewport?.[change]("scroll", fit);
  }

  function open({ focus = true } = {}) {
    if (isOpen()) return;
    claimSurface(surface);
    origin = page.activeElement;
    panel.hidden = false;
    button.setAttribute("aria-expanded", "true");
    fit();
    follow("addEventListener");
    onOpen?.();
    inboxMotion.appear(panel, { transform: "translateY(-4px)" });
    if (focus) engage();
  }

  /** Give the button the focus, or whoever had it before the panel took it. */
  function close({ returnFocus = true } = {}) {
    if (!isOpen()) return;
    const hadFocus = panel.contains(page.activeElement);
    panel.hidden = true;
    button.setAttribute("aria-expanded", "false");
    follow("removeEventListener");
    releaseSurface(surface);
    onClose?.();
    const target = returnFocus ? button : hadFocus && origin;
    if (target?.isConnected && target !== page.body) target.focus({ preventScroll: true });
    origin = null;
  }

  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-expanded", "false");
  button.addEventListener("click", () => (isOpen() ? close() : open()));
  panel.addEventListener("keydown", onInnerKey);
  panel.addEventListener("focusout", onFocusOut);
  openOnHover(button, "button", {
    isOpen, engage, element: surface.element, close: surface.close,
    open: () => open({ focus: focusOnHover && !typingIn(page) }),
  });

  return { element: panel, isOpen, open, close };
}
