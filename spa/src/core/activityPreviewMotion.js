import { MOTION_DURATION_MS, MOTION_EASING, prefersReducedMotion } from "./motion.js";
import { patchList } from "./patchList.js";

const states = new WeakMap();
const timing = { duration: MOTION_DURATION_MS, easing: MOTION_EASING };

function finishResize(preview, state, animation, observer, restoreScroll) {
  observer?.disconnect();
  if (states.get(preview) !== state) return;
  if (!state.hasRows) preview.replaceChildren();
  state.resize = null;
  animation.cancel();
  restoreScroll?.(preview);
}

function resizePreview(preview, state, before, height, restoreScroll) {
  const after = { height: `${height}px`, opacity: height ? 1 : 0, overflow: "clip" };
  const animation = preview.animate([before, after], { ...timing, fill: "both" });
  state.resize = animation;
  const observer = restoreScroll && typeof ResizeObserver === "function" ? new ResizeObserver(() => restoreScroll(preview)) : null;
  observer?.observe(preview);
  const finish = () => finishResize(preview, state, animation, observer, restoreScroll);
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
    resizePreview(preview, state, before, height, motion.restoreScroll);
  } else if (!state.hasRows) {
    preview.replaceChildren();
  }
  if (state.hasRows && before.opacity > 0) state.rowMoves = animatePreviewRows(preview, offsets);
}

function previewCanAnimate(preview, previous, opened, motion) {
  return motion && (!previous || previous.opened === opened)
    && typeof preview.animate === "function" && !prefersReducedMotion();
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
  if (measured) animatePreviewChange(preview, state, measured, motion);
}
