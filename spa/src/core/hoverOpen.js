// Open a menu by resting the mouse on its button.
//
// Hovering only ever opens. It never chooses, and a finger or a pen never
// counts as hovering. A press, a key and a tap keep working at once.
//
// What a hover opened stays only while the pointer is on the button or the
// menu. Pressing or typing in the menu, or clicking its button, keeps it open.

import { surfaceHoldsCaret } from "./openSurface.js";

export const HOVER_OPEN_MS = 1000;
/** Long enough to cross the gap between a button and its menu. */
export const HOVER_LEAVE_MS = 300;

/**
 * Follow the pointer over `selector` buttons inside `root`.
 *
 * `menu` is `{ isOpen(), open(button), close(), element(), engage() }`: `open`
 * shows it without moving focus out of a text field, and `engage` hands it
 * the focus a click would have.
 */
export function openOnHover(root, selector, menu) {
  const page = root.ownerDocument || root;
  let button = null;
  let opening = 0;
  let leaving = 0;
  let peeking = false;
  let watching = false;

  const buttonAt = (node) => {
    const found = node?.closest?.(selector);
    return found && root.contains(found) ? found : null;
  };
  const inMenu = (node) => Boolean(menu.element()?.contains(node));
  const stillPeeking = () => {
    peeking = peeking && menu.isOpen();
    return peeking;
  };

  function openNow() {
    if (!button?.isConnected || button.disabled || menu.isOpen() || surfaceHoldsCaret()) return;
    menu.open(button);
    peeking = menu.isOpen();
  }

  function leaveNow() {
    leaving = 0;
    if (stillPeeking()) menu.close();
    peeking = false;
    settle();
  }

  function moveTo(next, pressed) {
    if (next === button) return;
    clearTimeout(opening);
    button = next;
    if (next && !pressed) opening = setTimeout(openNow, HOVER_OPEN_MS);
  }

  function stayOrLeave(inside) {
    if (stillPeeking() && !inside) leaving ||= setTimeout(leaveNow, HOVER_LEAVE_MS);
    else {
      clearTimeout(leaving);
      leaving = 0;
    }
  }

  function onOver(event) {
    if (event.pointerType !== "mouse") return;
    const over = buttonAt(event.target);
    moveTo(over, event.buttons > 0);
    stayOrLeave(over || inMenu(event.target));
    settle();
  }

  // Leaving the window ends a rest that has not opened anything yet.
  const onOut = (event) => {
    if (!event.relatedTarget) moveTo(null);
  };

  /** Escape puts a peeked menu away from wherever the focus is. */
  const dismisses = (event) => event.key === "Escape" && !event.isComposing && !inMenu(event.target) && stillPeeking();

  function onUse(event) {
    if (dismisses(event)) {
      event.preventDefault();
      event.stopPropagation();
      menu.close();
    }
    if (event.type === "pointerdown" && buttonAt(event.target)) clearTimeout(opening);
    if (inMenu(event.target)) peeking = false;
  }

  function onClick(event) {
    if (!stillPeeking() || !buttonAt(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    peeking = false;
    menu.engage();
  }

  const LISTENERS = [
    ["pointerover", onOver], ["pointerout", onOut], ["pointerdown", onUse], ["keydown", onUse], ["input", onUse], ["click", onClick],
  ];

  /** The page is only listened to while there is something to follow. */
  function settle() {
    const wanted = Boolean(button || peeking);
    if (wanted === watching) return;
    watching = wanted;
    const change = wanted ? "addEventListener" : "removeEventListener";
    for (const [type, listener] of LISTENERS) page[change](type, listener, true);
  }

  const onEnter = (event) => {
    if (!watching) onOver(event);
  };
  root.addEventListener("pointerover", onEnter);

  return function dispose() {
    clearTimeout(opening);
    clearTimeout(leaving);
    root.removeEventListener("pointerover", onEnter);
    button = null;
    peeking = false;
    settle();
  };
}
