// An Inbox row's menu: what the reader can do to the row without opening it.
// The rows are the model's to list and to run (core/inboxRowActions.js).
import { createAnchoredMenu } from "./anchoredMenu.js";

/** `modelOf()` is the model of the moment, as for the row's own press. */
export function createInboxRowMenu(document, modelOf) {
  return createAnchoredMenu(document, {
    title: "Conversation actions",
    className: "inbox-row-menu",
    ownerSelector: "[data-row-menu]",
    itemsFor: (button) => modelOf().rowMenu?.optionsFor(button.dataset.rowMenu, Date.now()) || [],
    onChoose: (action, button) => void modelOf().rowMenu?.onChoose(button.dataset.rowMenu, action),
  });
}
