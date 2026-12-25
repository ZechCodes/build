// Whether the reader is in the middle of something a layout change would spoil:
// scrolling, a mouse press that may become a selection, or selected text.

import { readerIsMoving, wireReaderMotion } from "./paintKeepingPlace.js";

const mousePresses = new WeakMap();

/** Follow the reader anywhere in `doc`. Idempotent: one watch per document. */
export function watchReader(doc) {
  if (mousePresses.has(doc)) return;
  const mouse = { down: false };
  mousePresses.set(doc, mouse);
  wireReaderMotion(doc, { nested: true });
  // A touch is followed by its own events: scrolling cancels its pointer.
  const options = { capture: true, passive: true };
  const lift = () => { mouse.down = false; };
  doc.addEventListener("pointerdown", (event) => { mouse.down = event.pointerType === "mouse"; }, options);
  doc.addEventListener("pointerup", lift, options);
  doc.addEventListener("pointercancel", lift, options);
  // A press on a scrollbar can end without a `pointerup`.
  doc.addEventListener("pointermove", (event) => { if (!event.buttons) lift(); }, options);
}

const hasSelectedText = (doc) => doc.getSelection()?.isCollapsed === false;

export const readerIsBusy = (doc) =>
  Boolean(mousePresses.get(doc)?.down) || readerIsMoving(doc) || hasSelectedText(doc);
