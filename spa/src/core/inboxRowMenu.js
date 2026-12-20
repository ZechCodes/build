// An Inbox row's menu: what the reader can do to the row without opening it.
import { createPopupMenu } from "./popupMenu.js";

const GAP_PX = 4;

/** The Inbox lists only what is watched, so the switch always stands on. */
const ITEMS = Object.freeze([
  { id: "watch", label: "Watch", toggled: true, description: "Turn off to remove this from your Inbox" },
]);
const ACTIONS = Object.freeze({ watch: (model, key) => model.onUnwatch?.(key) });

/** `modelOf()` is the model of the moment, as for the row's own press. */
export function createInboxRowMenu(document, modelOf) {
  const menu = createPopupMenu(document, {
    title: "Conversation actions",
    className: "inbox-row-menu",
    ownerToggles: true,
    onChoose: (action, button) => ACTIONS[action](modelOf(), button.dataset.rowMenu),
    onOpenChange: (button, open) => button.setAttribute("aria-expanded", String(open)),
  });
  const below = (button) => (size) => {
    const box = button.getBoundingClientRect();
    const fits = box.bottom + GAP_PX + size.height <= document.defaultView.innerHeight;
    return { x: box.right - size.width, y: fits ? box.bottom + GAP_PX : box.top - GAP_PX - size.height };
  };
  const open = (button) => menu.show(button, ITEMS, below(button));

  return {
    toggle(button) {
      if (menu.owner() === button) menu.close(true);
      else open(button);
    },
    /** The arrows open a menu from its button. */
    onKey(event) {
      const button = event.target.closest?.("[data-row-menu]");
      if (!button || !["ArrowDown", "ArrowUp"].includes(event.key)) return;
      event.preventDefault();
      open(button);
    },
    /** A repaint writes the button shut again, or takes its row away. */
    settle() {
      const button = menu.owner();
      if (!button) return;
      if (button.isConnected) button.setAttribute("aria-expanded", "true");
      else menu.close();
    },
    close: () => menu.close(),
    dispose: menu.dispose,
  };
}
