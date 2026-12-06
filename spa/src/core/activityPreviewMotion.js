import { MOTION_DURATION_MS, MOTION_EASING, prefersReducedMotion } from "./motion.js";
import { readerIsMoving } from "./paintKeepingPlace.js";
import { patchList } from "./patchList.js";

const states = new WeakMap();
const timing = { duration: MOTION_DURATION_MS, easing: MOTION_EASING };

function finishResize(preview, state, animation, observer, motion) {
  observer?.disconnect();
  if (states.get(preview) === state) {
    if (!state.hasRows) preview.replaceChildren();
    state.resize = null;
    animation.cancel();
    motion.restoreScroll(preview);
  }
  motion.finished();
}

function resizePreview(preview, state, before, height, motion) {
  const after = { height: `${height}px`, opacity: height ? 1 : 0, overflow: "clip" };
  const animation = preview.animate([before, after], { ...timing, fill: "both" });
  state.resize = animation;
  motion.started(preview, height === 0);
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(() => motion.restoreScroll(preview)) : null;
  observer?.observe(preview);
  const finish = () => finishResize(preview, state, animation, observer, motion);
  animation.finished.then(finish, finish);
}

function animatePreviewRows(preview, offsets) {
  return [...preview.children].flatMap((row) => {
    const previous = offsets.get(row);
    if (previous === undefined) return [row.animate([{ opacity: 0 }, { opacity: 1 }], timing)];
    const moved = previous - row.offsetTop;
    return moved ? [row.animate([{ transform: `translateY(${moved}px)` }, { transform: "none" }], timing)] : [];
  });
}

function keyInitialRows(preview, rows) {
  [...preview.children].forEach((row, index) => row.setAttribute("data-key", rows[index].key));
}

function paintRows(preview, rows) {
  patchList(preview, rows, { keyOf: (row) => row.key, render: (row) => row.html });
}

function measurePreview(preview, previous) {
  const height = previous ? preview.getBoundingClientRect().height : 0;
  return {
    before: { height: `${height}px`, opacity: height ? Number(getComputedStyle(preview).opacity) : 0, overflow: "clip" },
    offsets: new Map([...preview.children].map((row) => [row, row.offsetTop])),
  };
}

function cancelPreviewMoves(previous) {
  previous?.resize?.cancel();
  previous?.rowMoves.forEach((animation) => animation.cancel());
}

function animatePreviewChange(preview, state, { before, offsets }, motion) {
  const height = state.hasRows ? preview.getBoundingClientRect().height : 0;
  if (!state.hasRows) [...preview.children].forEach((row) => { row.inert = true; });
  if (Math.abs(parseFloat(before.height) - height) > 0.5) {
    resizePreview(preview, state, before, height, motion);
  } else if (!state.hasRows) {
    preview.replaceChildren();
  }
  if (state.hasRows && before.opacity > 0) state.rowMoves.push(...animatePreviewRows(preview, offsets));
}

function previewCanAnimate(preview, previous, opened, motion) {
  return motion?.animate && (!previous || previous.opened === opened)
    && typeof preview.animate === "function" && !prefersReducedMotion();
}

function fadeHeadLabel(preview, state) {
  const selector = state.hasRows ? ".thread-activity-label" : ".thread-activity-preview";
  const label = preview.parentElement.querySelector(`.thread-activity-group-head ${selector}`);
  state.rowMoves.push(label.animate([{ opacity: 0 }, { opacity: Number(getComputedStyle(label).opacity) }], timing));
}

function previewMatches(previous, signature, opened, motion) {
  return previous?.signature === signature && previous.opened === opened
    && (motion || (!previous.resize && !previous.rowMoves.length));
}

/** Keep the closing rows in the reconciler's preview slot until their
 * animated height reaches zero. The summary stays in the keyed fold above. */
export function paintActivityPreview(preview, rows, opened, motion) {
  const previous = states.get(preview);
  const signature = rows.map((row) => row.html).join("");
  if (previewMatches(previous, signature, opened, motion)) return;

  const measured = previewCanAnimate(preview, previous, opened, motion) ? measurePreview(preview, previous) : null;
  const state = { hasRows: rows.length > 0, opened, signature, resize: null, rowMoves: [] };
  states.set(preview, state);
  cancelPreviewMoves(previous);

  if (!previous) keyInitialRows(preview, rows);
  else if (state.hasRows || !measured) paintRows(preview, rows);
  if (measured) {
    animatePreviewChange(preview, state, measured, motion);
    if (previous && previous.hasRows !== state.hasRows) fadeHeadLabel(preview, state);
  }
}

// While height is animated, scroll anchoring would otherwise shift the
// scrollTop behind the reader's back. Native range clamping still applies.
const anchorLocks = new WeakMap();

function lockNativeAnchor(scroller) {
  const lock = anchorLocks.get(scroller) || { users: 0, previous: scroller.style.overflowAnchor };
  if (lock.users++ === 0) {
    anchorLocks.set(scroller, lock);
    scroller.style.overflowAnchor = "none";
  }
}

function unlockNativeAnchor(scroller) {
  const lock = anchorLocks.get(scroller);
  if (--lock.users) return;
  scroller.style.overflowAnchor = lock.previous;
  anchorLocks.delete(scroller);
}

function scrollWasTaken(scroller, expectedTop) {
  const maximum = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  return Math.abs(scroller.scrollTop - Math.min(expectedTop, maximum)) >= 1 || readerIsMoving(scroller);
}

function revealFollowingRows(scroller, held, collapsing) {
  if (!held.atBottom || !collapsing || readerIsMoving(scroller)) return;
  const first = collapsing.parentElement.nextElementSibling;
  if (!first) return;
  const added = scroller.scrollHeight - held.scrollHeight;
  if (added <= 0) return;

  // The old preview is still full height on the first frame. Give the
  // appended rows their space over the same curve, so a bottom-pinned
  // reader follows only the net height change.
  const margin = parseFloat(getComputedStyle(first).marginBlockStart) || 0;
  const space = first.animate(
    [{ marginBlockStart: `${margin - added}px` }, { marginBlockStart: `${margin}px` }],
    { ...timing, fill: "both" },
  );
  for (let row = first; row; row = row.nextElementSibling) {
    row.animate([{ clipPath: "inset(100% 0 0)" }, { clipPath: "inset(0)" }], timing);
  }
  space.finished.then(() => space.cancel(), () => {});
}

export function createActivityPreviewMotion(scroller, held, animate, restore) {
  let collapsing;
  let expectedTop = null;
  let released = false;
  return {
    animate,
    started(preview, closing) {
      lockNativeAnchor(scroller);
      if (closing) collapsing = preview;
    },
    finished: () => unlockNativeAnchor(scroller),
    prepare: () => revealFollowingRows(scroller, held, collapsing),
    holdScroll: () => { expectedTop = scroller.scrollTop; },
    restoreScroll(preview) {
      if (released || expectedTop === null || !scroller.contains(preview)) return;
      if (scrollWasTaken(scroller, expectedTop)) {
        released = true;
        return;
      }
      restore();
      expectedTop = scroller.scrollTop;
    },
  };
}
