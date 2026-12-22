// The full name of what a composer tile only pictures, shown over it on hover
// and on keyboard focus. Touch has no hover: a tap opens a picture's preview, or
// the popover of any other file, which says the name itself.

import { placeAbove } from "./composerPopover.js";

const TIPPED = "[data-composer-tip]";

/** One tooltip for every tipped tile in `row`, present and future. */
export function wireComposerTips(row) {
  let tip = null;
  const hide = () => {
    tip?.remove();
    tip = null;
  };
  const show = (tile) => {
    hide();
    if (!tile || tile.getAttribute("aria-expanded") === "true") return;
    tip = row.ownerDocument.createElement("div");
    tip.className = "composer-tip";
    // The tile's label already says the name to a screen reader.
    tip.setAttribute("aria-hidden", "true");
    tip.textContent = tile.dataset.composerTip;
    row.ownerDocument.body.append(tip);
    placeAbove(tip, tile);
  };
  row.addEventListener("pointerover", ({ target, pointerType }) => {
    if (pointerType !== "touch") show(target.closest(TIPPED));
  });
  row.addEventListener("pointerout", hide);
  row.addEventListener("focusin", ({ target }) => {
    if (target.matches(":focus-visible")) show(target.closest(TIPPED));
  });
  for (const over of ["focusout", "pointerdown", "click"]) row.addEventListener(over, hide);
}
