// One split menu that stays put while what it offers changes: an open menu
// stays open, and its button keeps the focus.
import { mountSplitMenu } from "./splitButton.js";
import { patchSplitMenu } from "./splitMenuPatch.js";

/** Keep the menu whose markup already stands in `slot`. `buttonMarker` is the
 *  attribute its button is found by, `onChoose(optionId, button)` takes a pick,
 *  and `placement` is `mountSplitMenu`'s own. */
export function keepSplitMenu(slot, buttonMarker, onChoose, placement = {}) {
  let markup = slot.innerHTML;
  const button = slot.querySelector(".caret");
  button.setAttribute(buttonMarker, "");
  const menu = mountSplitMenu(slot, { followAnchor: true, ...placement, onChoose: (optionId) => onChoose(optionId, button) });
  return {
    button,
    update(next) {
      if (next === markup) return;
      patchSplitMenu(slot, markup, next);
      markup = next;
      menu.refreshMenu();
    },
    close: menu.closeMenu,
    reposition() {
      if (menu.isOpen()) menu.refreshMenu();
    },
  };
}
