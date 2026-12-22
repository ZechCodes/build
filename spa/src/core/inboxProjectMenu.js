// A project group's ⋯ menu in the Inbox: what the reader can do to the project.
// The menu stands on the body, outside the list, so the chosen action is handed
// back to the list as an event from the ⋯ button; core/inboxView.js acts on it.
import { createAnchoredMenu } from "./anchoredMenu.js";

export const PROJECT_ACTION_EVENT = "inbox-project-action";

const ITEMS = Object.freeze([
  { id: "workspaces", label: "Open Workspaces" },
  { id: "chat", label: "Chat" },
  { id: "create", label: "New workspace" },
  { id: "hide", label: "Hide" },
]);

const handBack = (action, button) => button.dispatchEvent(new CustomEvent(PROJECT_ACTION_EVENT, {
  bubbles: true,
  detail: { action, projectKey: button.dataset.projectTools },
}));

export function createInboxProjectMenu(document) {
  return createAnchoredMenu(document, {
    title: "Project actions",
    className: "inbox-project-menu",
    ownerSelector: "[data-project-tools]",
    itemsFor: () => ITEMS,
    onChoose: handBack,
  });
}
