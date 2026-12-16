// The shared motion contract, read from the page's own tokens.
//
// styles.css declares two durations and one curve — --motion-fast for a
// control answering, --motion-panel for something travelling, --motion-ease for
// both — and sets the durations to 0ms under reduced motion. A script-driven
// animation reads them here instead of keeping numbers of its own, so it cannot
// drift from the transition beside it.
//
// A duration of 0 means "arrive": apply the end state directly and do not call
// element.animate, so the work that follows an animation runs in the same task.

import { prefersReducedMotion } from "./motionSettings.js";

// What styles.css declares, for a caller that beats the stylesheet or a test
// with no CSS at all.
const DECLARED_MS = { fast: 120, panel: 190 };
const DECLARED_EASE = "cubic-bezier(.2,0,0,1)";

function token(name, doc) {
  const view = doc.defaultView;
  return view ? view.getComputedStyle(doc.documentElement).getPropertyValue(name).trim() : "";
}

function milliseconds(value) {
  const match = /^(\d*\.?\d+)(ms|s)$/.exec(value);
  if (!match) return null;
  return Number(match[1]) * (match[2] === "s" ? 1000 : 1);
}

/** How long a "fast" (control) or "panel" (travelling) change takes, in
 *  milliseconds. Zero under reduced motion. */
export function motionMs(name, doc = document) {
  if (!Object.hasOwn(DECLARED_MS, name)) throw new RangeError(`Unknown motion duration "${name}"`);
  if (prefersReducedMotion()) return 0;
  return milliseconds(token(`--motion-${name}`, doc)) ?? DECLARED_MS[name];
}

/** The one easing curve every transition in the contract uses. */
export function motionEase(doc = document) {
  return token("--motion-ease", doc) || DECLARED_EASE;
}

/** Timing options for element.animate: `{ duration, easing }`. */
export function motionTiming(name, doc = document) {
  return { duration: motionMs(name, doc), easing: motionEase(doc) };
}
