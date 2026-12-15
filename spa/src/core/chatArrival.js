// Which rows of a conversation are news, and so may ease in (#1664).
//
// A conversation paints from the cache, pages older rows in above the reader,
// and catches up on whatever it missed. None of that is something happening
// in front of the reader, and none of it moves. What does is a row landing at
// the tail of a conversation that was already on screen: a reply arriving, or
// the reader's own message taking its place.
//
// The motion is opacity alone (styles.css, `.chat-enter`): the row fades in
// where it stands, so it takes no room and moves nothing the reader is
// looking at.

import { prefersReducedMotion } from "./motionSettings.js";

export const ARRIVAL_CLASS = "chat-enter";

/// More rows than this in one paint is a backlog landing, not a reply.
const MOST_AT_ONCE = 3;

/// An activity run brings its own motion (core/activityPreviewMotion.js).
const HAS_ITS_OWN = "[data-activity-run]";

/// Long enough for the motion at its slowest, short enough that a panel shown
/// afterwards finds nothing left to play.
const LET_GO_AFTER_MS = 600;

function arrive(row) {
  const settle = (event) => {
    // A throbber finishing inside the row is not the row arriving.
    if (event && event.target !== row) return;
    row.classList.remove(ARRIVAL_CLASS);
    row.removeEventListener("animationend", settle);
    row.removeEventListener("animationcancel", settle);
    clearTimeout(timer);
  };
  // The class comes off when the motion ends: a row that keeps it would play
  // again every time a later paint moved it. A hidden panel runs no motion and
  // so ends none, which is what the timer is for.
  const timer = setTimeout(settle, LET_GO_AFTER_MS);
  row.addEventListener("animationend", settle);
  row.addEventListener("animationcancel", settle);
  row.classList.add(ARRIVAL_CLASS);
}

const follows = (earlier, later) =>
  Boolean(earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING);

function canAnimate(timeline) {
  return !timeline.ownerDocument.hidden && !timeline.closest("[hidden], [inert]") && !prefersReducedMotion();
}

/**
 * Watch one paint of `timeline`. Called BEFORE the rows are patched; `onEnter`
 * is the patch's hook for a row it had to make, and `settle()` runs after it.
 */
export function watchArrivals(timeline, accepts = (row) => !row.matches(HAS_ITS_OWN)) {
  // Null on a first paint, which is the cache's and never moves.
  const tail = timeline.lastElementChild;
  const arrived = [];
  return {
    onEnter: (row) => { arrived.push(row); },
    settle() {
      if (!tail || !arrived.length || arrived.length > MOST_AT_ONCE) return;
      // The old tail gone is another conversation taking the place over, or
      // "No conversation yet." giving way to the cache. Neither is a reply.
      if (tail.parentNode !== timeline) return;
      if (!arrived.every((row) => follows(tail, row))) return;
      if (!canAnimate(timeline)) return;
      for (const row of arrived) if (accepts(row)) arrive(row);
    },
  };
}
