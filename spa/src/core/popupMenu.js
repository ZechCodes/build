import { watchAnchor } from "./anchorWatch.js";
import { abovePhoneBar } from "./phoneBottomBar.js";
import { menuButtonMarkup } from "./splitButton.js";
import "../styles/popupMenu.css";

const ITEM = ".mi";
const GAP_PX = 8;
const clamp = (value, extent, bound) => Math.max(GAP_PX, Math.min(value, bound - extent - GAP_PX));

/** Where each key takes focus among a menu's rows. */
export const MENU_MOVES = Object.freeze({
  ArrowDown: (index, count) => (index + 1) % count,
  ArrowUp: (index, count) => (index + count - 1) % count,
  Home: () => 0,
  End: (_index, count) => count - 1,
});

/**
 * One menu at a time, opened for an `owner` element in a list the cache
 * repaints. It stands on the body, above the scrolling list, so a repaint
 * cannot replace its controls mid-gesture. A press outside, a scroll that moves
 * the owner, a resize, Tab and Escape shut it.
 *
 * `onChoose(action, owner)` hears the chosen row. `ownerToggles` leaves a
 * press on the owner to the owner's own click, which can then shut the menu.
 * `onOpenChange(owner, open)` hears each opening and each shutting.
 */
export function createPopupMenu(document, { title, className, onChoose, ownerToggles = false, refocusOnMove = false, onOpenChange = () => {} }) {
  const window = document.defaultView;
  let popup = null;
  let owner = null;
  let anchor = null;

  const close = (restoreFocus = false) => {
    if (!popup) return;
    const closing = owner;
    popup.remove();
    popup = null;
    owner = null;
    onOpenChange(closing, false);
    if (restoreFocus && closing.isConnected) closing.focus({ preventScroll: true });
  };
  const choose = (item) => {
    if (item.getAttribute("aria-disabled") === "true") return;
    const chosenFor = owner;
    close(true);
    onChoose(item.dataset.action, chosenFor);
  };
  const onMenuKey = (event) => {
    const items = [...popup.querySelectorAll(ITEM)];
    const focused = document.activeElement;
    event.stopPropagation();
    if (Object.hasOwn(MENU_MOVES, event.key)) {
      event.preventDefault();
      items[MENU_MOVES[event.key](items.indexOf(focused), items.length)].focus();
    }
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); choose(focused); }
    if (event.key === "Tab") close();
  };

  function stand(place) {
    const size = popup.getBoundingClientRect();
    const { x, y } = place(size);
    popup.style.left = `${clamp(x, size.width, window.innerWidth)}px`;
    popup.style.top = `${clamp(y, size.height, abovePhoneBar(document, window.innerHeight))}px`;
    anchor = watchAnchor(owner);
  }

  /** `place(size)` answers the corner the menu wants; the viewport bounds it. */
  const show = (nextOwner, items, place) => {
    close();
    if (!items.length) return false;
    owner = nextOwner;
    const wrapper = document.createElement("div");
    wrapper.innerHTML = menuButtonMarkup("", items, { title });
    popup = wrapper.querySelector(".splitmenu");
    popup.classList.add("popup-menu", className);
    popup.hidden = false;
    document.body.append(popup);
    stand(place);
    popup.addEventListener("keydown", onMenuKey);
    popup.addEventListener("click", (event) => {
      const item = event.target.closest(ITEM);
      if (item) choose(item);
    });
    popup.querySelector(ITEM).focus({ preventScroll: true });
    onOpenChange(owner, true);
    return true;
  };

  const inside = (target) => popup.contains(target) || (ownerToggles && owner.contains(target));
  const onOutside = (event) => { if (popup && !inside(event.target)) close(); };
  // An anchor can move in a scroll event before the window resize event.
  // Restore a focused menu to its owner before removing its controls.
  const onMove = () => close(refocusOnMove && popup?.contains(document.activeElement));
  const onScroll = (event) => { if (popup && !popup.contains(event.target) && anchor.moved()) onMove(); };
  const onEscape = (event) => {
    if (popup && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(true); }
  };
  document.addEventListener("pointerdown", onOutside, true);
  document.addEventListener("click", onOutside, true);
  document.addEventListener("keydown", onEscape, true);
  document.addEventListener("scroll", onScroll, true);
  window.addEventListener("resize", onMove);

  return {
    show,
    close,
    owner: () => owner,
    contains: (target) => Boolean(popup?.contains(target)),
    /** A repaint of the list put `nextOwner` in the owner's place. */
    adopt(nextOwner, place) {
      owner = nextOwner;
      stand(place);
    },
    dispose() {
      close();
      document.removeEventListener("pointerdown", onOutside, true);
      document.removeEventListener("click", onOutside, true);
      document.removeEventListener("keydown", onEscape, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onMove);
    },
  };
}
