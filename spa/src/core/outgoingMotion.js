// A message the reader sends travels from the composer to its row (#418).
//
// The words leave the box at the press and the row is painted a moment later,
// by which time the box is empty and may be shorter. So a send is two calls:
// `captureOutgoingMessage(box)` while the words are still in it, then
// `play(row)` once the row is painted and the scroll has settled.
//
// The row itself moves, by a transform and its opacity: it takes its room at
// once, nothing around it moves, and there is no second copy for a screen
// reader. Nothing is written on the row, so a patch cannot end the motion.
//
// A capture plays once and only for the press that made it. A row painted by
// history, an acknowledgement, a retry or another client has no capture.

import { ARRIVAL_CLASS } from "./chatArrival.js";
import { motionTiming } from "./motionTokens.js";

/// A row painted later than this is not seen as the press's answer.
const STALE_AFTER_MS = 1000;
const STARTING_OPACITY = 0.35;
const SCROLLS = /auto|scroll/;

function scrollerOf(row) {
  const view = row.ownerDocument.defaultView;
  for (let parent = row.parentElement; parent; parent = parent.parentElement) {
    if (SCROLLS.test(view.getComputedStyle(parent).overflowY)) return parent;
  }
  return row.ownerDocument.scrollingElement || row.ownerDocument.documentElement;
}

/// What the reader sees of a scroller, and where its content ends. The page's
/// own scroller is seen through the window, not through its box.
function viewportOf(scroller) {
  const page = scroller.ownerDocument;
  const box = scroller.getBoundingClientRect();
  const isPage = scroller === page.scrollingElement || scroller === page.documentElement;
  const contentTop = isPage ? box.top : box.top - scroller.scrollTop;
  return {
    top: isPage ? 0 : box.top,
    bottom: isPage ? page.defaultView.innerHeight : box.bottom,
    contentEnd: contentTop + scroller.scrollHeight,
  };
}

/// How far below its resting place the row starts: level with the composer's
/// bottom edge, or the end of the list where that is nearer. A row moved past
/// the end would grow the scroll height, and a reader at the bottom would
/// stop counting as there. Null for a row the reader cannot see.
function distanceTo(row, origin) {
  const rest = row.getBoundingClientRect();
  const seen = viewportOf(scrollerOf(row));
  if (!rest.height || rest.bottom <= seen.top || rest.top >= seen.bottom) return null;
  return Math.min(origin.bottom, seen.contentEnd) - rest.bottom;
}

const canPlay = (row) =>
  Boolean(row?.isConnected) && !row.ownerDocument.hidden && !row.closest("[hidden], [inert]");

function travel(row, origin) {
  const timing = motionTiming("panel", row.ownerDocument);
  if (!timing.duration) return;
  const distance = distanceTo(row, origin);
  if (distance === null) return;
  // The arrival fade would play over the same opacity.
  row.classList.remove(ARRIVAL_CLASS);
  row.animate([
    { transform: `translateY(${distance}px)`, opacity: STARTING_OPACITY },
    { transform: "translateY(0px)", opacity: 1 },
  ], timing);
}

/**
 * Remember where `box`, the visible composer, stands. Call it before the box
 * is cleared. The first `play(row)` spends the capture, whether or not the row
 * could move; null is a row that was never painted.
 */
export function captureOutgoingMessage(box) {
  let origin = box?.getBoundingClientRect();
  if (!origin?.height) origin = null;
  const pressedAt = performance.now();
  return {
    play(row) {
      const from = origin;
      origin = null;
      if (!from || performance.now() - pressedAt > STALE_AFTER_MS || !canPlay(row)) return;
      travel(row, from);
    },
  };
}

/**
 * The captures whose rows are painted later than the press, by operation.
 * `land` runs after every paint of `conversation`; `rowOf(operationId)` answers
 * the painted row or null. Painting another conversation drops the rest: the
 * reader left, and a row found on the way back is history.
 * `sameConversation(owner, painted)` says whether two stand for one conversation.
 */
export function createOutgoingSends(sameConversation = Object.is) {
  const waiting = new Map();
  return {
    hold(operationId, conversation, sent) {
      waiting.set(operationId, { conversation, sent });
    },
    land(conversation, rowOf) {
      for (const [operationId, { conversation: owner, sent }] of waiting) {
        const stillShown = sameConversation(owner, conversation);
        const row = stillShown ? rowOf(operationId) : null;
        if (stillShown && !row) continue;
        waiting.delete(operationId);
        sent.play(row);
      }
    },
  };
}
