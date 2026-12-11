import { MOTION_DURATION_MS, MOTION_EASING, prefersReducedMotion } from "./motionSettings.js";
import { readerIsMoving } from "./paintKeepingPlace.js";
import { measurePreviewRows, paintPreviewRows, previewRowsAreSliding } from "./activityPreviewRows.js";

const states = new WeakMap();
const closingPreviews = new WeakMap();
const timing = { duration: MOTION_DURATION_MS, easing: MOTION_EASING };
const resizeTiming = { ...timing, fill: "both" };

function finishResize(resize, animation) {
  if (resize.animation !== animation) return;
  const { preview, state, observer, motion } = resize;
  observer?.disconnect();
  resize.disclosure?.animation?.cancel();
  if (states.get(preview) === state) {
    if (!state.hasRows) preview.replaceChildren();
    state.resize = null;
    animation.cancel();
    motion.restoreScroll(preview);
  }
  motion.finished(resize);
}

const disclosureFrame = (height) => ({ height: `${height}px`, minBlockSize: "0px", overflow: "clip" });

function playDisclosure(disclosure, before) {
  const previous = disclosure.animation;
  disclosure.animation = disclosure.element.animate([disclosureFrame(before), disclosureFrame(disclosure.height)], resizeTiming);
  previous?.cancel();
}

function playResize(resize, before, disclosureHeight = 0) {
  const previous = resize.animation;
  const animation = resize.preview.animate([before, resize.after], resizeTiming);
  resize.animation = animation;
  previous?.cancel();
  if (resize.disclosure) playDisclosure(resize.disclosure, disclosureHeight);
  const finish = () => finishResize(resize, animation);
  animation.finished.then(finish, finish);
}

function resizePreview(preview, state, before, height, motion, disclosure) {
  const after = { height: `${height}px`, opacity: height ? 1 : 0, overflow: "clip" };
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(() => resize.motion.restoreScroll(preview)) : null;
  const resize = { preview, state, motion, observer, after, disclosure, animation: null, reveal: [], followers: new Set() };
  state.resize = resize;
  playResize(resize, before);
  motion.started(resize, height === 0);
  observer?.observe(preview);
}

function keyInitialRows(preview, rows) {
  [...preview.children].forEach((row, index) => row.setAttribute("data-key", rows[index].key));
}

function previewFrame(preview, wasPainted) {
  const height = wasPainted ? preview.getBoundingClientRect().height : 0;
  return { height: `${height}px`, opacity: height ? Number(getComputedStyle(preview).opacity) : 0, overflow: "clip" };
}

function closingDisclosure(head, previous, hasRows) {
  if (!head || hasRows || !previous?.hasRows || previous.hasDisclosure) return null;
  return { element: head, height: head.getBoundingClientRect().height };
}

function measurePreview(preview, previous, head, hasRows) {
  const before = previewFrame(preview, previous);
  return {
    before,
    paintedRows: before.opacity > 0 ? measurePreviewRows(preview) : null,
    disclosure: closingDisclosure(head, previous, hasRows),
  };
}

function animatePreviewChange(preview, state, { before, disclosure }, motion) {
  const height = state.hasRows ? preview.getBoundingClientRect().height : 0;
  if (!state.hasRows) [...preview.children].forEach((row) => { row.inert = true; });
  if (Math.abs(parseFloat(before.height) - height) > 0.5) {
    resizePreview(preview, state, before, height, motion, disclosure);
  } else if (!state.hasRows) {
    preview.replaceChildren();
  }
}

function previewCanAnimate(preview, previous, opened, motion) {
  return !opened && motion?.canAnimate(preview, previous) && !previous?.opened
    && typeof preview.animate === "function" && !prefersReducedMotion();
}

function previewMatches(preview, previous, signature, opened, motion) {
  return previous?.signature === signature && previous.opened === opened
    && (motion || (!previous.resize && !previewRowsAreSliding(preview)));
}

function updatePreview(preview, rows, state, previous, measured, motion) {
  if (!previous) keyInitialRows(preview, rows);
  else paintPreviewRows(preview, state.hasRows || !measured ? rows : null, measured?.paintedRows);
  if (!measured) return;
  animatePreviewChange(preview, state, measured, motion);
}

/** Keep the closing rows in the reconciler's preview slot until their
 * animated height reaches zero. A newly added disclosure grows into place
 * above them during the same transition. */
export function paintActivityPreview(preview, rows, opened, motion) {
  const previous = states.get(preview);
  const signature = rows.map((row) => row.html).join("");
  const head = preview.parentElement?.querySelector(":scope > .thread-activity-group-head");
  if (previewMatches(preview, previous, signature, opened, motion)) {
    previous.hasDisclosure = Boolean(head);
    return;
  }
  const state = { hasRows: rows.length > 0, hasDisclosure: Boolean(head), opened, signature, resize: null };
  const measured = previewCanAnimate(preview, previous, opened, motion) ? measurePreview(preview, previous, head, state.hasRows) : null;
  states.set(preview, state);
  previous?.resize?.animation.cancel();

  updatePreview(preview, rows, state, previous, measured, motion);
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
    const disclosureHeight = transition.disclosure?.element.getBoundingClientRect().height ?? 0;
    const disclosureDelta = (transition.disclosure?.height ?? 0) - disclosureHeight;
    deltas.set(transition.preview.parentElement, parseFloat(transition.after.height) - parseFloat(before.height) + disclosureDelta);
    transition.motion = motion;
    playResize(transition, before, disclosureHeight);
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
