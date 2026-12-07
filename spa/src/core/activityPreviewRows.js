import { MOTION_DURATION_MS, MOTION_EASING } from "./motionSettings.js";
import { patchList } from "./patchList.js";

const slides = new WeakMap();
const timing = { duration: MOTION_DURATION_MS, easing: MOTION_EASING, fill: "both" };

export function previewRowsAreSliding(preview) {
  return slides.has(preview);
}

export function measurePreviewRows(preview) {
  const edge = preview.getBoundingClientRect().top;
  return new Map([...preview.children].map((row) => {
    const { top, bottom } = row.getBoundingClientRect();
    return [row, { top: top - edge, bottom: bottom - edge, opacity: Number(getComputedStyle(row).opacity) }];
  }));
}

function stopSlide(preview) {
  const slide = slides.get(preview);
  if (!slide) return;
  slides.delete(preview);
  slide.animations.forEach((animation) => animation.cancel());
}

function discardExit(exits, row, done) {
  row.remove();
  exits.delete(row);
  done();
}

function holdExit(row, exits) {
  // The keyed list retains this row until the slide ends. Take it out of
  // layout so the settled window still has the height of its latest rows.
  Object.assign(row.style, { position: "absolute", insetInline: "0", top: "0" });
  row.inert = true;
  return new Promise((resolve) => exits.set(row, resolve));
}

function reconcileRows(preview, rows, exits) {
  return patchList(preview, rows, {
    keyOf: (row) => row.key,
    render: (row) => row.html,
    onExit: exits && ((row) => holdExit(row, exits)),
  });
}

function animateRow(row, start, end, rest) {
  if (start.top === rest.top && end.top === rest.top && start.opacity === end.opacity) return [];
  const frame = ({ top, opacity }) => ({ transform: `translateY(${top - rest.top}px)`, opacity });
  return [row.animate([frame(start), frame(end)], timing)];
}

function slideExits(exits, before, settled, edge) {
  const animations = [];
  for (const [row, done] of [...exits].reverse()) {
    const start = before.get(row);
    if (!start || start.bottom <= 0) {
      discardExit(exits, row, done);
      continue;
    }
    edge -= start.bottom - start.top;
    animations.push(...animateRow(row, start, { top: edge, opacity: start.opacity }, settled.get(row)));
  }
  return animations;
}

function slideLiveRows(live, before, settled) {
  let edge = Math.max(0, ...[...before.values()].map((row) => row.bottom));
  return live.flatMap((row) => {
    const end = settled.get(row);
    const previous = before.get(row);
    const top = Math.max(edge, end.top);
    if (!previous) edge = top + end.bottom - end.top;
    return animateRow(row, previous ?? { top, opacity: 0 }, end, end);
  });
}

function playSlide(preview, before, live, exits) {
  const settled = measurePreviewRows(preview);
  const animations = [
    ...slideLiveRows(live, before, settled),
    ...slideExits(exits, before, settled, settled.get(live[0])?.top ?? 0),
  ];
  if (!animations.length) return;
  const clip = preview.animate([{ overflow: "clip" }, { overflow: "clip" }], timing);
  const slide = { animations: [...animations, clip], exits };
  slides.set(preview, slide);
  clip.finished.then(() => {
    if (slides.get(preview) !== slide) return;
    exits.forEach((done, row) => discardExit(exits, row, done));
    stopSlide(preview);
  }, () => {});
}

// A null row list is a closing preview. Its last live rows stay until the
// height animation finishes, and any running slide continues from this frame.
export function paintPreviewRows(preview, rows, before) {
  const exits = slides.get(preview)?.exits ?? new Map();
  stopSlide(preview);
  if (!before?.size) {
    exits.forEach((done, row) => discardExit(exits, row, done));
    if (rows) reconcileRows(preview, rows);
    return;
  }

  const live = rows ? reconcileRows(preview, rows, exits) : [...preview.children].filter((row) => !exits.has(row));
  for (const row of live) {
    const done = exits.get(row);
    exits.delete(row);
    done?.();
  }
  playSlide(preview, before, live, exits);
}
