// How the composer stands: open, as a field above its controls, or collapsed.
// Collapsed with text it keeps one full line for it above the controls;
// collapsed and empty, everything shares one row.
//
// Focusing the message field opens it. It stays open while anything of the
// composer's is in use: focus on any of its controls, a press on one (Safari
// gives a pressed button no focus, or gives it to an ancestor), or a hold,
// which recording and open popovers take. It collapses COLLAPSE_DELAY_MS after
// that ends, and not under a reader who is scrolling or selecting. Nothing is
// remounted: the change is two classes, and the stylesheet lays the same nodes
// out differently.

import { motionMs, motionEase } from "./motionTokens.js";
import { readerIsBusy, watchReader } from "./readerActivity.js";

/** How long the composer stays open once nothing in it is in use. */
export const COLLAPSE_DELAY_MS = 15_000;
/** How soon a collapse that a busy reader put off is tried again. */
const BUSY_READER_RETRY_MS = 250;

const EXPANDED = "is-expanded";
/** The field has a row of its own: the composer is open, or holds text. */
const STACKED = "is-stacked";
const mounted = new WeakMap();

/** The expansion controller of the composer `input` belongs to, for the parts
 *  mounted apart from it. */
export const composerExpansionOf = (input) => mounted.get(input) || null;

/** Move `element` from where it stood to where it now stands. */
function travel(element, before, frames) {
  element.getAnimations?.().forEach((animation) => { if (animation.id === EXPANDED) animation.cancel(); });
  const duration = motionMs("panel", element.ownerDocument);
  if (!duration || typeof element.animate !== "function") return;
  const keyframes = frames(before, element.getBoundingClientRect());
  if (!keyframes) return;
  element.animate(keyframes, { id: EXPANDED, duration, easing: motionEase(element.ownerDocument) });
}

// The bottom edge is anchored by the page, so growing the height grows upward.
const boxFrames = (radius) => (before, after) => before.height !== after.height && [
  { height: `${before.height}px`, borderRadius: radius },
  { height: `${after.height}px` },
];

// The field moves inside the box, so it is placed from the box's bottom edge.
const fieldFrames = (boxBefore, boxAfter) => (before, after) => {
  const x = before.left - after.left;
  const y = (before.bottom - boxBefore.bottom) - (after.bottom - boxAfter.bottom);
  return (x || y) && [{ transform: `translate(${x}px, ${y}px)` }, { transform: "none" }];
};

/** `fit()` sizes the open field to its text. The controller's own `fit` stands
 *  in for it wherever text is set without an `input` event. */
export function mountComposerExpansion(root, { box, input, fit = () => {} }) {
  const doc = root.ownerDocument;
  const holds = new Set();
  let pressedInside = false;
  let disposed = false;
  let countdown = null;

  const isExpanded = () => box.classList.contains(EXPANDED);
  const needsOwnRow = (expanded) => expanded || input.value.trim() !== "";

  function set(expanded) {
    const stacked = needsOwnRow(expanded);
    if (expanded === isExpanded() && stacked === box.classList.contains(STACKED)) return;
    // Read mid-flight, so a reversal starts from where the box is on screen.
    const boxBefore = box.getBoundingClientRect();
    const inputBefore = input.getBoundingClientRect();
    const radius = doc.defaultView.getComputedStyle(box).borderRadius;
    box.classList.toggle(EXPANDED, expanded);
    box.classList.toggle(STACKED, stacked);
    if (expanded) fit();
    else input.scrollTop = 0;
    travel(box, boxBefore, boxFrames(radius));
    const boxAfter = box.getBoundingClientRect();
    travel(input, inputBefore, fieldFrames(boxBefore, boxAfter));
  }

  const inUse = () => holds.size > 0 || pressedInside || root.contains(doc.activeElement);
  const stopCountdown = () => { clearTimeout(countdown); countdown = null; };
  const collapse = () => {
    countdown = readerIsBusy(doc) ? setTimeout(collapse, BUSY_READER_RETRY_MS) : null;
    if (countdown === null) set(false);
  };
  const countDownUnlessInUse = () => {
    if (disposed) return;
    if (inUse() || !isExpanded()) stopCountdown();
    else countdown ??= setTimeout(collapse, COLLAPSE_DELAY_MS);
  };
  // Focus has not landed yet while `focusout` runs.
  const settle = () => queueMicrotask(countDownUnlessInUse);
  const expand = () => { set(true); settle(); };

  const onPress = (event) => {
    pressedInside = isExpanded() && root.contains(event.target);
    settle();
  };
  const onFocusIn = (event) => {
    if (event.target === input) set(true);
    // An ancestor holds the composer too, so focus there has not gone elsewhere.
    else if (!root.contains(event.target) && !event.target.contains(root)) pressedInside = false;
    settle();
  };
  const keepShape = () => set(isExpanded());

  watchReader(doc);
  doc.addEventListener("pointerdown", onPress, true);
  doc.addEventListener("focusin", onFocusIn);
  root.addEventListener("focusout", settle);
  input.addEventListener("input", keepShape);
  // A draft that is there first has nowhere to move from.
  box.classList.toggle(STACKED, needsOwnRow(isExpanded()));

  const controller = {
    isExpanded,
    /** Open the composer without moving the focus. */
    expand,
    /** The text, or the field's width, changed without an `input` event. */
    fit() {
      fit();
      keepShape();
    },
    /** Keep the composer as it stands until the returned release is called: a
     *  popover opened from the collapsed row does not open the composer. */
    hold() {
      const token = {};
      holds.add(token);
      settle();
      return () => { if (holds.delete(token)) settle(); };
    },
    /** Open the composer with the caret after the draft. */
    focus() {
      expand();
      input.focus({ preventScroll: true });
      input.setSelectionRange(input.value.length, input.value.length);
    },
    dispose() {
      disposed = true;
      stopCountdown();
      doc.removeEventListener("pointerdown", onPress, true);
      doc.removeEventListener("focusin", onFocusIn);
      root.removeEventListener("focusout", settle);
      input.removeEventListener("input", keepShape);
      if (mounted.get(input) === controller) mounted.delete(input);
    },
  };
  mounted.set(input, controller);
  return controller;
}
