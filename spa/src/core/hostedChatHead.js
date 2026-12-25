// What a conversation's head carries when it stands in the conversation host
// (core/conversationHost.js): Back to the list before what it says, the layout
// menu after, and no pin: where the conversation sits is the layout's to say.
// core/chatHeader.js puts the controls in an agent's head. On a phone the chat
// fills the screen and the layout menu gives way to an X that puts the panel
// away (styles/layout.css). The host answers the presses; the sheet shows Back
// only where list and conversation share one panel.

import { backButtonHtml } from "./backBadge.js";
import { ICON_X } from "./icons.js";
import { layoutMenuButtonHtml } from "./layoutMenu.js";
import { PIN_CLASS } from "./pinControl.js";
import { esc } from "./text.js";

export const inboxBackHtml = (className, attributes = "data-chat-back") =>
  backButtonHtml(className, attributes);

export const projectsBackHtml = (className) =>
  inboxBackHtml(className, "data-projects-back");

const CLOSE_LABEL = "Close chat";

/** The X that puts a phone's full-screen panel away; the sheet shows it only
 *  there. core/conversationHost.js answers a chat's, core/inboxShell.js the Inbox's. */
export const panelCloseHtml = (label = CLOSE_LABEL) => `<button type="button" class="iconbtn panel-close"
    data-panel-close title="${label}" aria-label="${label}">${ICON_X}</button>`;

/** The end of a panel's head: the layout menu, or on a phone the X. Both are
 *  always there and the sheet shows one, so a resize needs no repaint. */
export const panelEndHtml = (closeLabel) => `${layoutMenuButtonHtml()}${panelCloseHtml(closeLabel)}`;

const WAITING = "data-chat-waiting";

/** The head a conversation wears while it is still being found (a project's
 *  owner is read before its rail goes up): the way back and the layout menu,
 *  so a single panel is never a pane with no way out of it. */
export const waitingHeadHtml = () =>
  `<section class="rail-panel" ${WAITING}><header class="rail-head">${inboxBackHtml("chat-back")}${projectsBackHtml("chat-back")}${panelEndHtml()}</header></section>`;

/** The stand-in head under `host`, or null once a conversation is there. */
export const waitingHead = (host) => host?.querySelector(`[${WAITING}]`) || null;

/** Take the pin out of a head that stands in the host. */
export function standHostedHead(head) {
  head?.querySelector(`.${PIN_CLASS}`)?.remove();
}
