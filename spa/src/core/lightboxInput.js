// The keyboard and the finger in the attachment lightbox: Tab stays inside it,
// and the arrows and a sideways swipe step through the list, unless what is
// showing has a use for them itself.

import { DOCUMENT_BODY } from "./documentFrame.js";

/** How far a finger has to travel sideways, in px, for a swipe to count. */
const SWIPE_MIN_PX = 48;

const END = "thread-lightbox-end";

/** Stands after everything else in the dialog. Keys pressed inside a page in a
 *  frame never reach the document, so Tab out of one lands here, not outside. */
export const LIGHTBOX_END_HTML = `<span class="${END}" tabindex="0"></span>`;

const FOCUSABLE = `:is(button, input, select, textarea):not(:disabled), a[href], summary, iframe, [tabindex="0"]:not(.${END})`;

const reachable = (element) => !element.closest("[hidden]") && (element.checkVisibility?.() ?? true);

/** Tab and Shift+Tab go round the lightbox's own controls and never leave it. */
function trapFocus(dialog, event) {
  if (event.key !== "Tab") return;
  const stops = [...dialog.querySelectorAll(FOCUSABLE)].filter(reachable);
  if (!stops.length) return;
  const at = stops.indexOf(dialog.ownerDocument.activeElement);
  const next = event.shiftKey ? (at <= 0 ? stops.length - 1 : at - 1) : (at + 1) % stops.length;
  event.preventDefault();
  stops[next].focus();
}

const STEPS = { ArrowLeft: -1, ArrowRight: 1 };

/** A playing video seeks with the arrows, a document scrolls with them, and
 *  Alt with one is the browser's Back. */
const arrowIsTaken = ({ target, altKey, ctrlKey, metaKey }) => altKey || ctrlKey || metaKey
  || Boolean(target?.closest?.(`.video-player, ${DOCUMENT_BODY}`));

/** Answers a function that stops listening. */
export function wireLightboxKeys(dialog, step) {
  const doc = dialog.ownerDocument;
  dialog.querySelector(`.${END}`).onfocus = () => dialog.querySelector("button").focus();
  // On the document rather than the dialog: a press on a thumbnail leaves
  // focus where it was until the dialog has finished opening, and the arrows
  // should work from the first frame.
  const onKeydown = (event) => {
    trapFocus(dialog, event);
    const by = STEPS[event.key];
    if (!by || arrowIsTaken(event)) return;
    event.preventDefault();
    step(by);
  };
  doc.addEventListener("keydown", onKeydown);
  return () => doc.removeEventListener("keydown", onKeydown);
}

/** Whether a sideways drag from here scrolls something inside the stage. */
function scrollsSideways(from, stage) {
  const view = stage.ownerDocument.defaultView;
  for (let element = from; element && element !== stage; element = element.parentElement) {
    if (element.scrollWidth > element.clientWidth
      && /auto|scroll/.test(view.getComputedStyle(element).overflowX)) return true;
  }
  return false;
}

/** A sideways swipe on the media or its backdrop steps; a mostly-vertical one is a scroll. */
export function wireSwipe(stage, step) {
  let start = null;
  stage.addEventListener("touchstart", (event) => {
    // Dragging a control should never step between files.
    if (event.target.closest(".video-player-controls, button")) {
      start = null;
      return;
    }
    // A second finger makes it a pinch, which steps nowhere.
    const touch = event.touches?.length > 1 ? null : event.changedTouches?.[0];
    start = touch && !scrollsSideways(event.target, stage) ? { x: touch.clientX, y: touch.clientY } : null;
  }, { passive: true });
  stage.addEventListener("touchend", (event) => {
    const touch = event.changedTouches?.[0];
    if (!start || !touch) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    start = null;
    if (Math.abs(dx) >= SWIPE_MIN_PX && Math.abs(dx) > Math.abs(dy)) step(dx < 0 ? 1 : -1);
  });
}
