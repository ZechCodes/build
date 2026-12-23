// Whether the composer stands as one line or as a field above its controls.
//
// Focusing the message field opens it. It stays open while anything of the
// composer's is in use: focus on any of its controls, a press on one (Safari
// gives a pressed button no focus, or gives it to an ancestor), or a hold,
// which recording and open popovers take. Nothing is remounted: the change is
// one class, and the stylesheet lays the same nodes out differently.

import { motionMs, motionEase } from "./motionTokens.js";

const EXPANDED = "is-expanded";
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

export function mountComposerExpansion(root, { box, input, onChange = () => {} }) {
  const doc = root.ownerDocument;
  const holds = new Set();
  let pressedInside = false;
  let disposed = false;

  const isExpanded = () => box.classList.contains(EXPANDED);

  function set(expanded) {
    if (expanded === isExpanded()) return;
    // Read mid-flight, so a reversal starts from where the box is on screen.
    const boxBefore = box.getBoundingClientRect();
    const inputBefore = input.getBoundingClientRect();
    const radius = doc.defaultView.getComputedStyle(box).borderRadius;
    box.classList.toggle(EXPANDED, expanded);
    if (!expanded) input.scrollTop = 0;
    onChange(expanded);
    travel(box, boxBefore, boxFrames(radius));
    const boxAfter = box.getBoundingClientRect();
    travel(input, inputBefore, fieldFrames(boxBefore, boxAfter));
  }

  const inUse = () => holds.size > 0 || pressedInside || root.contains(doc.activeElement);
  // Focus has not landed yet while `focusout` runs.
  const settle = () => queueMicrotask(() => { if (!disposed && !inUse()) set(false); });

  const onPress = (event) => {
    pressedInside = isExpanded() && root.contains(event.target);
    if (!pressedInside) settle();
  };
  const onFocusIn = (event) => {
    if (event.target === input) set(true);
    // An ancestor holds the composer too, so focus there has not gone elsewhere.
    else if (!root.contains(event.target) && !event.target.contains(root)) { pressedInside = false; settle(); }
  };

  doc.addEventListener("pointerdown", onPress, true);
  doc.addEventListener("focusin", onFocusIn);
  root.addEventListener("focusout", settle);

  const controller = {
    isExpanded,
    /** Open the composer without moving the focus. */
    expand: () => set(true),
    /** Keep the composer as it stands until the returned release is called: a
     *  popover opened from the collapsed row does not open the composer. */
    hold() {
      const token = {};
      holds.add(token);
      return () => { if (holds.delete(token)) settle(); };
    },
    /** Open the composer with the caret after the draft. */
    focus() {
      set(true);
      input.focus({ preventScroll: true });
      input.setSelectionRange(input.value.length, input.value.length);
    },
    dispose() {
      disposed = true;
      doc.removeEventListener("pointerdown", onPress, true);
      doc.removeEventListener("focusin", onFocusIn);
      root.removeEventListener("focusout", settle);
      if (mounted.get(input) === controller) mounted.delete(input);
    },
  };
  mounted.set(input, controller);
  return controller;
}
