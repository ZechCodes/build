// The one popover the composer opens, over its model settings and over a file
// in the preview strip. It stands on the page's body, because the strip scrolls
// sideways and would clip it, and it opens upward from its anchor.
//
// It claims Escape with preventDefault, so one press closes the popover and
// leaves the activity panel behind it open.

import { motionTiming } from "./motionTokens.js";

const EDGE = 8;
const GAP = 8;
const FOCUSABLE = "input:checked, button:not([disabled]), input:not([disabled]), [href]";

const clamp = (value, lower, upper) => Math.max(lower, Math.min(value, Math.max(lower, upper)));

function visibleArea(window) {
  const viewport = window.visualViewport;
  return {
    top: viewport?.offsetTop || 0,
    width: viewport?.width || window.innerWidth,
    height: viewport?.height || window.innerHeight,
  };
}

/** Stand a fixed `element` above `anchor`, inside what the keyboard leaves. */
export function placeAbove(element, anchor) {
  const area = visibleArea(element.ownerDocument.defaultView);
  const from = anchor.getBoundingClientRect();
  const above = from.top - GAP - area.top - EDGE;
  element.style.maxHeight = `${Math.max(above, area.height / 2)}px`;
  const size = element.getBoundingClientRect();
  element.style.left = `${clamp(from.left, EDGE, area.width - size.width - EDGE)}px`;
  element.style.top = `${clamp(from.top - GAP - size.height, area.top + EDGE, area.top + area.height - size.height - EDGE)}px`;
}

function fade(element, entering) {
  const timing = motionTiming("panel", element.ownerDocument);
  if (!timing.duration || typeof element.animate !== "function") return null;
  const shut = { opacity: 0, transform: "translateY(6px)" };
  const standing = element.ownerDocument.defaultView.getComputedStyle(element);
  const from = entering ? shut : { opacity: standing.opacity, transform: standing.transform };
  element.getAnimations().forEach((animation) => animation.cancel());
  return element.animate([from, entering ? { opacity: 1, transform: "none" } : shut], { ...timing, fill: entering ? "none" : "forwards" });
}

/** Open `html` above `anchor`. Returns `{ element, place, isOpen, close }`;
 *  `close(true)` gives the focus back to the anchor. */
export function openComposerPopover({ anchor, label, html, className = "", onClose = () => {} }) {
  const document = anchor.ownerDocument;
  const window = document.defaultView;
  const element = document.createElement("div");
  element.className = `composer-popover ${className}`.trim();
  element.setAttribute("role", "dialog");
  element.setAttribute("aria-label", label);
  element.innerHTML = html;
  document.body.append(element);
  anchor.setAttribute("aria-expanded", "true");
  let open = true;

  const reposition = () => { if (anchor.isConnected) placeAbove(element, anchor); };
  const listeners = new window.AbortController();
  const { signal } = listeners;

  function close(restoreFocus = false) {
    if (!open) return;
    open = false;
    listeners.abort();
    anchor.setAttribute("aria-expanded", "false");
    element.inert = true;
    if (restoreFocus && anchor.isConnected) anchor.focus({ preventScroll: true });
    onClose();
    const leaving = fade(element, false);
    if (leaving) leaving.finished.then(() => element.remove(), () => element.remove());
    else element.remove();
  }

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    close(true);
  }, { capture: true, signal });
  document.addEventListener("pointerdown", (event) => {
    if (!element.contains(event.target) && !anchor.contains(event.target)) close();
  }, { capture: true, signal });
  // Tabbing out of the popover shuts it, so focus never sits behind it.
  element.addEventListener("focusout", ({ relatedTarget }) => {
    if (relatedTarget && !element.contains(relatedTarget)) close();
  }, { signal });
  window.addEventListener("resize", reposition, { signal });
  window.visualViewport?.addEventListener("resize", reposition, { signal });

  reposition();
  fade(element, true);
  element.querySelector(FOCUSABLE)?.focus({ preventScroll: true });
  return { element, place: reposition, isOpen: () => open, close };
}
