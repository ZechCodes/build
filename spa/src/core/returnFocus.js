import { revealWithin } from "./scrollWithin.js";

const READER_MOVES = ["wheel", "touchstart", "pointerdown", "keydown"];

let stopWaiting = null;
let stopHolding = null;

/** The control with this id. A page and a dialog over it can both list the same
 *  project, so `surface` says which of them is meant. */
export function elementById(id, surface) {
  if (!id) return null;
  return surface ? [...surface.querySelectorAll("[id]")].find((each) => each.id === id) : document.getElementById(id);
}

function focusHeading(surface) {
  const heading = [...surface.querySelectorAll("h1, h2")].find((each) => each.checkVisibility?.() !== false);
  if (!heading) return;
  if (!heading.hasAttribute("tabindex")) heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
}

function focusTarget(target) {
  const folded = target?.closest("details");
  if (folded) folded.open = true;
  target?.focus({ preventScroll: true });
  return Boolean(target) && document.activeElement === target;
}

/** Show `target` in the dialog it is in, and again whenever what is drawn above
 *  it lands late and pushes it away, until the reader moves on. */
function holdInView(target, dialog) {
  revealWithin(dialog, target);
  if (typeof ResizeObserver === "undefined") return;
  const reveal = () => {
    if (document.activeElement === target) revealWithin(dialog, target);
    else stopHolding?.();
  };
  const resized = new ResizeObserver(reveal);
  for (let part = target; part !== dialog; part = part.parentElement) {
    for (const beside of part.parentElement.children) resized.observe(beside);
  }
  stopHolding = () => {
    resized.disconnect();
    for (const move of READER_MOVES) dialog.removeEventListener(move, stopHolding, { capture: true });
    stopHolding = null;
  };
  for (const move of READER_MOVES) dialog.addEventListener(move, stopHolding, { capture: true, passive: true });
}

/** Give focus back to the control `find` names. A page that reads its rows
 *  after it mounts has no such control yet, so its heading holds focus until
 *  the control appears or the reader moves on. `dialog` is where the control
 *  is, when that is a dialog: it is scrolled to there, and the page isn't. */
export function returnFocus(find, dialog) {
  stopWaiting?.();
  stopHolding?.();
  const surface = dialog ?? document.querySelector("#root");
  const landed = () => {
    const target = find();
    if (!focusTarget(target)) return false;
    if (dialog?.contains(target)) holdInView(target, dialog);
    return true;
  };
  if (landed()) return;
  focusHeading(surface);
  const held = document.activeElement;
  const observer = new MutationObserver(() => {
    const moved = document.activeElement !== held && document.activeElement !== document.body;
    if (moved || landed()) stopWaiting?.();
  });
  stopWaiting = () => {
    observer.disconnect();
    stopWaiting = null;
  };
  observer.observe(surface, { childList: true, subtree: true });
}
