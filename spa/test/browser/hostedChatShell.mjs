// The page a conversation stands in since #1667, for a fixture that mounts the
// production rail itself and wants nothing else of the app: index.html's own
// body, the real layout controller, and the conversation host marked the way
// core/conversationHost.js marks it for an agent's chat. A fixture that wants
// the host's own choosing (rows, Back, Open in project) mounts the whole shell
// instead (sidePanelSeed.mjs).

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const body = readFileSync(fileURLToPath(new URL("../../index.html", import.meta.url)), "utf8")
  .match(/<body>([\s\S]*)<\/body>/)[1];

/** index.html changes under these fixtures; a part that moved says so here
 *  rather than leaving a fixture standing on a page nobody ships. */
function filled(html, empty, full) {
  if (html.split(empty).length !== 2) throw new Error(`index.html no longer has exactly one ${empty}`);
  return html.replace(empty, full);
}

/** The shell with a stand-in toolbar and page, the host holding an agent's chat
 *  (or, for a fixture of the inbox alone, `conversation: "none"`). */
export function hostedShellHtml({ toolbar = "", root = "", conversation = "agent" } = {}) {
  const withToolbar = filled(body, '<div id="toolbar"></div>', `<div id="toolbar">${toolbar}</div>`);
  const withRoot = filled(withToolbar, '<main id="root"></main>', `<main id="root">${root}</main>`);
  return filled(withRoot, 'data-conversation="none"', `data-conversation="${conversation}"`);
}

/** What a fixture adds to its own modules to stand the layout. */
export const hostedLayoutModule = { layout: "src/core/layoutController.js" };

/**
 * Runs in the page, before the rail is mounted: the layout controller on its
 * default preference with the conversation as the panel's face. From 901px
 * that is the docked One column; below it the floating panel, opened.
 * `page.evaluate(standHostedLayout, "list")` leaves the panel on the inbox, the
 * conversation mounted behind it and unseen.
 */
export async function standHostedLayout(face = "detail") {
  const { layout } = window.__layoutModules;
  layout.disposeLayout();
  const conversation = document.querySelector("#conversation-host")?.dataset.conversation;
  layout.setConversationShown(conversation === "agent" || conversation === "task");
  await layout.initLayout();
  if (face === "detail") layout.revealFace("detail", { still: true });
}

/** What a fixture adds to stand the layout on a saved preference. */
export const savedLayoutModules = { layout: "src/core/layoutController.js", ui: "src/core/localUiStore.js" };

/**
 * Runs in the page: the layout controller restored on the saved layout
 * `preferred`, the way a reload restores it and with no movement. Workspace
 * floats the panel at every width, shut until `open`, and then at rest.
 */
export async function standSavedLayout({ preferred, open = false }) {
  const { layout, ui } = window.__layoutModules;
  layout.disposeLayout();
  await ui.writeUiRecord(layout.LAYOUT_ADDRESS, { mode: preferred });
  await layout.initLayout();
  if (!open) return;
  layout.setPanelOpen(true);
  await Promise.all(document.querySelector("#side-panel").getAnimations().map((moving) => moving.finished.catch(() => {})));
}

/** Runs in the page: resolves once the side panel's own movement is over. A
 *  fixture that opens the floating panel as a reader does measures it at rest,
 *  never part-way through the card's opening (it grows from 98.5%). */
export const sidePanelAtRest = () => Promise.all(document.querySelector("#side-panel").getAnimations()
  .map((moving) => moving.finished.catch(() => {})));
