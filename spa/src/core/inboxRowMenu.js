// An Inbox row's menu: what the reader can do to the row without opening it.
import { createAnchoredMenu } from "./anchoredMenu.js";

/** The Inbox lists only what is watched, so the switch always stands on. */
const ITEMS = Object.freeze([
  { id: "watch", label: "Watch", toggled: true, description: "Turn off to remove this from your Inbox" },
]);
const ACTIONS = Object.freeze({ watch: (model, key) => model.onUnwatch?.(key) });

/** `modelOf()` is the model of the moment, as for the row's own press. */
export function createInboxRowMenu(document, modelOf) {
  return createAnchoredMenu(document, {
    title: "Conversation actions",
    className: "inbox-row-menu",
    ownerSelector: "[data-row-menu]",
    itemsFor: () => ITEMS,
    onChoose: (action, button) => ACTIONS[action](modelOf(), button.dataset.rowMenu),
  });
}
