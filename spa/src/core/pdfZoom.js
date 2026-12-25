// How far in a PDF is shown (#583): the buttons, a pinch, and Ctrl with the
// wheel, which is also how a trackpad pinches. The column is as wide as the
// zoom says, and the point zoomed at stays where it is on the screen.

import { pageAt } from "./pdfPages.js";

/** 1 is a page as wide as the view. */
const LEVELS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
const MIN = LEVELS[0];
const MAX = LEVELS.at(-1);

const WHEEL_RATE = 0.01;

/** One turn of a mouse wheel is worth no more than this. */
const WHEEL_MOST = 25;

const within = (value, least, most) => Math.min(most, Math.max(least, value));

/** What of the document is at this point of the screen. */
function anchorAt(column, { x, y }) {
  const page = pageAt(column, y);
  const { left, top, width, height } = page.getBoundingClientRect();
  return { page, across: (x - left) / width, down: (y - top) / height };
}

function bringTo(scroller, { page, across, down }, { x, y }) {
  const { left, top, width, height } = page.getBoundingClientRect();
  scroller.scrollLeft += left + across * width - x;
  scroller.scrollTop += top + down * height - y;
}

const middleOf = (scroller) => {
  const { left, top, width, height } = scroller.getBoundingClientRect();
  return { x: left + width / 2, y: top + height / 2 };
};

const between = ([one, other]) => ({ x: (one.clientX + other.clientX) / 2, y: (one.clientY + other.clientY) / 2 });
const apart = ([one, other]) => Math.hypot(one.clientX - other.clientX, one.clientY - other.clientY);

/** Two fingers zoom about the point between them, and carry it along. */
function wirePinch(scroller, { zoom, anchor, zoomTo }) {
  let pinch = null;
  scroller.addEventListener("touchstart", ({ touches }) => {
    pinch = touches.length === 2
      ? { from: zoom(), apart: Math.max(1, apart(touches)), anchor: anchor(between(touches)) }
      : null;
  }, { passive: true });
  scroller.addEventListener("touchmove", (event) => {
    if (!pinch || event.touches.length !== 2) return;
    // The page behind must not zoom as well.
    if (event.cancelable) event.preventDefault();
    zoomTo(pinch.from * (apart(event.touches) / pinch.apart), between(event.touches), pinch.anchor);
  }, { passive: false });
  const end = () => { pinch = null; };
  scroller.addEventListener("touchend", end);
  scroller.addEventListener("touchcancel", end);
}

function wireWheel(scroller, { zoom, zoomTo }) {
  scroller.addEventListener("wheel", (event) => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    const turned = within(event.deltaY, -WHEEL_MOST, WHEEL_MOST);
    zoomTo(zoom() * Math.exp(-turned * WHEEL_RATE), { x: event.clientX, y: event.clientY });
  }, { passive: false });
}

/**
 * Zoom `column` inside `scroller`. `onZoom({ zoom, least, most })` hears each
 * change. Answers what the buttons do: `closer`, `further` and `fit`.
 */
export function pdfZoom(scroller, column, onZoom) {
  let zoom = 1;
  const anchor = (point) => anchorAt(column, point);
  const zoomTo = (wanted, point = middleOf(scroller), held = anchor(point)) => {
    zoom = within(wanted, MIN, MAX);
    column.style.width = `${zoom * 100}%`;
    bringTo(scroller, held, point);
    onZoom({ zoom, least: zoom === MIN, most: zoom === MAX });
  };
  const gestures = { zoom: () => zoom, anchor, zoomTo };
  wirePinch(scroller, gestures);
  wireWheel(scroller, gestures);
  return {
    closer: () => zoomTo(LEVELS.find((level) => level > zoom + 0.01) ?? MAX),
    further: () => zoomTo(LEVELS.findLast((level) => level < zoom - 0.01) ?? MIN),
    fit: () => zoomTo(1),
  };
}
