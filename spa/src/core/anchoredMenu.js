// A popup menu (core/popupMenu.js) opened from a button in a list the cache
// repaints: it hangs under its button, or over it when the viewport has no room
// below, and the button says whether it is open.
import { createPopupMenu } from "./popupMenu.js";

const GAP_PX = 4;
const OPENING_KEYS = Object.freeze(["ArrowDown", "ArrowUp"]);

/** Which of the button's edges the menu lines up with. */
const ALIGNED_X = Object.freeze({
  start: (box) => box.left,
  end: (box, size) => box.right - size.width,
});

const besideOwner = (button, align) => (size) => {
  const box = button.getBoundingClientRect();
  const fits = box.bottom + GAP_PX + size.height <= button.ownerDocument.defaultView.innerHeight;
  return { x: ALIGNED_X[align](box, size), y: fits ? box.bottom + GAP_PX : box.top - GAP_PX - size.height };
};

/**
 * `ownerSelector` finds the buttons that open the menu, `itemsFor(button)`
 * lists the rows one offers and `onChoose(action, button)` hears the row taken.
 * `align` is the button's edge the menu lines up with.
 */
export function createAnchoredMenu(document, { title, className, ownerSelector, itemsFor, onChoose, refocusOnMove, align = "end" }) {
  const menu = createPopupMenu(document, {
    title,
    className,
    ownerToggles: true,
    refocusOnMove,
    onChoose,
    onOpenChange: (button, open) => button.setAttribute("aria-expanded", String(open)),
  });
  const open = (button) => menu.show(button, itemsFor(button), besideOwner(button, align));

  return {
    toggle(button) {
      if (menu.owner() === button) menu.close(true);
      else open(button);
    },
    /** The arrows open a menu from its button. */
    onKey(event) {
      const button = event.target.closest?.(ownerSelector);
      if (!button || !OPENING_KEYS.includes(event.key)) return;
      event.preventDefault();
      open(button);
    },
    contains: menu.contains,
    owner: menu.owner,
    /** A repaint writes the button shut again, moves it, or takes it away.
     *  `successorOf(button)` finds the one that stands for it now. */
    settle(successorOf = (button) => button) {
      const button = menu.owner();
      if (!button) return;
      const next = successorOf(button);
      if (!next?.isConnected) return menu.close();
      next.setAttribute("aria-expanded", "true");
      menu.adopt(next, besideOwner(next, align));
    },
    close: () => menu.close(),
    dispose: menu.dispose,
  };
}
