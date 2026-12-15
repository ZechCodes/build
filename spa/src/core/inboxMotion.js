// Inbox motion (#1666), on the shared motion tokens (#1663).
//
// Group moves are measured, not timed: a section's place on screen is read
// before the list changes, the list changes at once, and the section then
// travels from where it was to where it now belongs. A move interrupted
// half way therefore starts its way back from exactly where it stands.
// Keyboard focus and input never wait on any of it, a cache update that moves
// nothing starts nothing, and reduced motion ends every animation at once.

const FALLBACK_MS = Object.freeze({ fast: 120, panel: 190 });
const FALLBACK_EASE = "cubic-bezier(.2,0,0,1)";
const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";
const TRAVELLING = "inbox-travelling";
const SMALLEST_MOVE = 0.5;

function milliseconds(text) {
  const value = parseFloat(text);
  if (!Number.isFinite(value)) return null;
  return /ms\s*$/.test(text) ? value : value * 1000;
}

const prefersReducedMotion = (view) => view?.matchMedia?.(REDUCED_MOTION).matches === true;

/** `{ duration, easing }` for a pace (`fast` or `panel`) where `element` stands. */
export function motionTiming(element, pace) {
  const view = element.ownerDocument.defaultView;
  if (prefersReducedMotion(view)) return { duration: 0, easing: FALLBACK_EASE };
  const style = view.getComputedStyle(element);
  return {
    duration: milliseconds(style.getPropertyValue(`--motion-${pace}`)) ?? FALLBACK_MS[pace],
    easing: style.getPropertyValue("--motion-ease").trim() || FALLBACK_EASE,
  };
}

export function createInboxMotion() {
  const running = new Map(); // Animation -> its one-time cleanup
  let preference = null;

  /** End everything where it belongs, now. */
  function settle() {
    for (const [animation, finish] of [...running]) {
      animation.cancel();
      finish();
    }
  }

  const onPreference = (event) => { if (event.matches) settle(); };

  function watchPreference(view) {
    if (preference || !view?.matchMedia) return;
    preference = view.matchMedia(REDUCED_MOTION);
    preference.addEventListener?.("change", onPreference);
  }

  function unwatchPreference() {
    preference?.removeEventListener?.("change", onPreference);
    preference = null;
  }

  function start(element, keyframes, timing) {
    try {
      return element.animate(keyframes, timing);
    } catch {
      return null; // A theme's easing this browser cannot read moves nothing.
    }
  }

  function play(element, keyframes, pace, afterwards = null) {
    if (typeof element.animate !== "function") return null;
    const timing = motionTiming(element, pace);
    const animation = timing.duration > 0 ? start(element, keyframes, timing) : null;
    if (!animation) return null;
    const finish = () => {
      if (!running.delete(animation)) return;
      afterwards?.();
      if (!running.size) unwatchPreference();
    };
    running.set(animation, finish);
    animation.onfinish = finish;
    animation.oncancel = finish;
    watchPreference(element.ownerDocument.defaultView);
    return animation;
  }

  function travel(element, distance, lifted) {
    const animation = play(element, [{ transform: `translateY(${distance}px)` }, { transform: "none" }], "panel",
      () => element.classList.remove(TRAVELLING));
    if (animation && lifted) element.classList.add(TRAVELLING);
  }

  /**
   * Read where `elements` stand, in-flight moves included, and end those
   * moves. Call it before the DOM changes; call what it returns afterwards to
   * send each element from where it stood to where it is now. `lifted` are
   * the elements that pass over the others on the way.
   */
  function capture(elements) {
    const stoodAt = new Map(elements.map((element) => [element, element.getBoundingClientRect().top]));
    settle();
    return (lifted = new Set()) => {
      const moves = [...stoodAt].map(([element, top]) => [element, top - element.getBoundingClientRect().top])
        .filter(([, distance]) => Math.abs(distance) >= SMALLEST_MOVE);
      for (const [element, distance] of moves) travel(element, distance, lifted.has(element));
    };
  }

  /** Content that has just been shown. */
  const appear = (element, from = {}) => play(element, [{ opacity: 0, ...from }, { opacity: 1 }], "fast");

  /** A control saying that it changed. */
  const pulse = (element) => play(element, [{ transform: "scale(.6)", opacity: 0.4 }, { transform: "none", opacity: 1 }], "fast");

  return { capture, appear, pulse, settle };
}

/** The Inbox has one list, one header and one popover: they share a stage. */
export const inboxMotion = createInboxMotion();
