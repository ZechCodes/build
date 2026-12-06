import { MOTION_DURATION_MS, MOTION_EASING, prefersReducedMotion } from "./motion.js";
import { readerIsMoving } from "./paintKeepingPlace.js";
import { patchList } from "./patchList.js";

const states = new WeakMap();
const closingPreviews = new WeakMap();
const timing = { duration: MOTION_DURATION_MS, easing: MOTION_EASING };
const resizeTiming = { ...timing, fill: "both" };

function finishResize(resize, animation) {
  if (resize.animation !== animation) return;
  const { preview, state, observer, motion } = resize;
  observer?.disconnect();
  if (states.get(preview) === state) {
    if (!state.hasRows) preview.replaceChildren();
    state.resize = null;
    animation.cancel();
    motion.restoreScroll(preview);
  }
  motion.finished(resize);
}

function playResize(resize, before) {
  const previous = resize.animation;
  const animation = resize.preview.animate([before, resize.after], resizeTiming);
  resize.animation = animation;
  previous?.cancel();
  const finish = () => finishResize(resize, animation);
  animation.finished.then(finish, finish);
}

function resizePreview(preview, state, before, height, motion) {
  const after = { height: `${height}px`, opacity: height ? 1 : 0, overflow: "clip" };
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(() => resize.motion.restoreScroll(preview)) : null;
  const resize = { preview, state, motion, observer, after, animation: null, reveal: [], followers: new Set() };
  state.resize = resize;
  playResize(resize, before);
  motion.started(resize, height === 0);
  observer?.observe(preview);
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

function previewFrame(preview, wasPainted) {
  const height = wasPainted ? preview.getBoundingClientRect().height : 0;
  return { height: `${height}px`, opacity: height ? Number(getComputedStyle(preview).opacity) : 0, overflow: "clip" };
}

function measurePreview(preview, previous) {
  return {
    before: previewFrame(preview, previous),
    offsets: new Map([...preview.children].map((row) => [row, row.offsetTop])),
  };
}

function cancelPreviewMoves(previous) {
  previous?.resize?.animation.cancel();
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
  return motion?.canAnimate(preview, previous) && (!previous || previous.opened === opened)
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

const startMargin = (row) => parseFloat(getComputedStyle(row).marginBlockStart) || 0;

function cancelReveals(resize) {
  resize.reveal.forEach(({ animations }) => animations.forEach((animation) => animation.cancel()));
}

function measureReveal(group, previewEdge, totalDistance, shifts) {
  const { boundary, first, last, distance } = group;
  const edge = boundary.getBoundingClientRect().bottom;
  const from = Math.max(previewEdge + totalDistance, edge + distance);
  const to = Math.max(previewEdge, edge + (shifts.get(boundary)?.bottom ?? 0));
  const clips = [];
  for (let row = first; row; row = row.nextElementSibling) {
    const top = row.getBoundingClientRect().top;
    clips.push({ row, from: from - top, to: to - top - (shifts.get(row)?.top ?? 0) });
    if (row === last) break;
  }
  return { ...group, margin: startMargin(first), clips };
}

function playReveal({ clips, margin, distance, ...group }) {
  // The margin releases space for the whole batch while a shared edge
  // keeps it below the closing preview and any preceding batch.
  const { first } = group;
  const space = first.animate(
    [{ marginBlockStart: `${margin - distance}px` }, { marginBlockStart: `${margin}px` }],
    resizeTiming,
  );
  const masks = clips.map(({ row, from, to }) => row.animate([
    { clipPath: `inset(${from}px 0 0)` },
    { clipPath: `inset(${to}px 0 0)` },
  ], resizeTiming));
  return { ...group, margin, animations: [space, ...masks] };
}

function remainingReveals(reveals, first) {
  const timeline = first.parentElement;
  if (reveals[0]?.first !== first || reveals.some((group) =>
    group.first.parentElement !== timeline || group.last.parentElement !== timeline)) return [];
  return reveals.map(({ boundary, first, last, margin }) => ({
    boundary, first, last, distance: margin - startMargin(first),
  }));
}

function playFollowingReveals(preview, first, remaining, distance, shifts) {
  const last = first.parentElement.lastElementChild;
  const tail = remaining.at(-1);
  const added = distance - remaining.reduce((sum, group) => sum + group.distance, 0);
  if (!tail) remaining.push({ boundary: preview, first, last, distance });
  else if (tail.last !== last) remaining.push({ boundary: tail.last, first: tail.last.nextElementSibling, last, distance: added });

  // Read every row at its natural position before applying any margins.
  const edge = preview.getBoundingClientRect().bottom;
  let total = 0;
  const measured = remaining.map((group) => {
    total += group.distance;
    return measureReveal(group, edge, total, shifts);
  });
  return measured.map(playReveal);
}

function continueResizes(resize, motion, first) {
  const deltas = new Map();
  for (const transition of [resize, ...resize.followers]) {
    if (states.get(transition.preview)?.resize !== transition) continue;
    const before = previewFrame(transition.preview, true);
    deltas.set(transition.preview.parentElement, parseFloat(transition.after.height) - parseFloat(before.height));
    transition.motion = motion;
    playResize(transition, before);
  }
  // A fold can grow or close within a batch. Its own rows hold their height
  // at the join, and the clip edges follow the later rows down or up as it eases.
  const shifts = new Map();
  let height = 0;
  for (let row = first; row; row = row.nextElementSibling) {
    const top = height;
    height += deltas.get(row) ?? 0;
    shifts.set(row, { top, bottom: height });
  }
  return shifts;
}

function tailIsChanging(resize, motion, timeline) {
  if (!motion) return false;
  return timeline.lastElementChild !== resize.reveal.at(-1)?.last
    || [...resize.followers].some((follower) => follower.motion === motion);
}

function revealFollowingRows(scroller, held, resize, nextMotion) {
  if (!resize) return;
  const { preview, state } = resize;
  const first = preview.parentElement?.nextElementSibling;
  if (!first || states.get(preview) !== state) return;
  if (scroller.scrollHeight === held.scrollHeight && !tailIsChanging(resize, nextMotion, first.parentElement)) return;

  // Leave each existing batch at its current position. New siblings get
  // the remaining difference in height in their own batch below them.
  const remaining = remainingReveals(resize.reveal, first);
  cancelReveals(resize);
  const distance = scroller.scrollHeight - held.scrollHeight;
  const shifts = nextMotion ? continueResizes(resize, nextMotion, first) : new Map();
  resize.reveal = playFollowingReveals(preview, first, remaining, distance, shifts);
  resize.observer?.observe(first.parentElement);
}

function followsClosingPreview(preview, resize) {
  const row = preview.parentElement;
  const closingRow = resize?.preview.parentElement;
  return closingRow?.parentElement === row.parentElement
    && Boolean(closingRow.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING);
}

export function createActivityPreviewMotion(scroller, held, animate, restore) {
  const followsTail = animate && held.atBottom && !readerIsMoving(scroller);
  const active = animate ? closingPreviews.get(scroller) : null;
  const previous = active?.reveal.length ? active : null;
  let closing;
  let expectedTop = null;
  let released = false;
  const outgoing = () => (followsTail && closing) || previous;
  const motion = {
    canAnimate(preview, wasPainted) {
      // A new fold reveals at full height with its batch. A change to an
      // existing fold eases inside that fold without shifting its siblings.
      return animate && (wasPainted || !followsClosingPreview(preview, outgoing()));
    },
    started(resize, isClosing) {
      lockNativeAnchor(scroller);
      const outer = outgoing();
      if (followsClosingPreview(resize.preview, outer)) {
        resize.outer = outer;
        outer.followers.add(resize);
        return;
      }
      if (!isClosing) return;
      closing = resize;
      closingPreviews.set(scroller, resize);
    },
    finished(resize) {
      if (closingPreviews.get(scroller) === resize) closingPreviews.delete(scroller);
      resize.outer?.followers.delete(resize);
      cancelReveals(resize);
      unlockNativeAnchor(scroller);
    },
    prepare() {
      if (closing && followsTail) revealFollowingRows(scroller, held, closing);
      else if (previous) revealFollowingRows(scroller, held, previous, motion);
    },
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
  return motion;
}
