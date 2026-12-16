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

/** The shell with a stand-in toolbar and page, the host holding an agent's chat. */
export function hostedShellHtml({ toolbar = "", root = "" } = {}) {
  const withToolbar = filled(body, '<div id="toolbar"></div>', `<div id="toolbar">${toolbar}</div>`);
  const withRoot = filled(withToolbar, '<main id="root"></main>', `<main id="root">${root}</main>`);
  return filled(withRoot, 'data-conversation="none"', 'data-conversation="agent"');
}

/** What a fixture adds to its own modules to stand the layout. */
export const hostedLayoutModule = { layout: "src/core/layoutController.js" };

/** What a fixture adds to the rail's context: the host's rail has no strip, no
 *  pin and no card of its own (core/agentRail.js `hostSeamOf`). */
export const HOSTED_RAIL = { hosted: true };

/**
 * Runs in the page, before the rail is mounted: the layout controller on its
 * default preference with the conversation as the panel's face. From 901px
 * that is the docked One column; below it the floating panel, opened.
 */
export async function standHostedLayout() {
  const { layout } = window.__layoutModules;
  layout.disposeLayout();
  await layout.initLayout();
  layout.revealFace("detail", { still: true });
}
