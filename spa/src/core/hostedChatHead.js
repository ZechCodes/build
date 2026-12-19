// What a conversation's head carries when it stands in the conversation host
// (core/conversationHost.js): Back to the list before what it says,
// Open in project and the layout menu after, and no pin: where the conversation sits is
// the layout's to say. On a phone the chat fills the screen and the layout menu
// gives way to an X that puts the panel away (styles/layout.css). The host answers the presses; the sheet shows Back only
// where list and conversation share one panel.

import { setHidden } from "../dom.js";
import { ICON_CHEVRON_LEFT, ICON_EXTERNAL_LINK, ICON_X } from "./icons.js";
import { layoutMenuButtonHtml } from "./layoutMenu.js";
import { PIN_CLASS } from "./pinControl.js";
import { esc } from "./text.js";

const BACK = "[data-chat-back]";
const OPEN_IN_PROJECT = "[data-chat-open-project]";
const OPEN_LABEL = "Open in project";

export const inboxBackHtml = (className, attributes = "data-chat-back") =>
  `<button type="button" class="${className}" ${attributes} aria-label="Back to Inbox" title="Back to Inbox">${ICON_CHEVRON_LEFT}</button>`;

export const projectsBackHtml = (className) =>
  `<button type="button" class="${className}" data-projects-back aria-label="Back to Projects" title="Back to Projects">${ICON_CHEVRON_LEFT}</button>`;

const endHtml = (href) => `<a class="iconbtn chat-open-project" data-chat-open-project
    href="${esc(href)}" title="${OPEN_LABEL}" aria-label="${OPEN_LABEL}">${ICON_EXTERNAL_LINK}</a>${panelEndHtml()}`;

const CLOSE_LABEL = "Close chat";

/** The X that puts a phone's full-screen panel away; the sheet shows it only
 *  there, and core/conversationHost.js answers it. */
export const panelCloseHtml = () => `<button type="button" class="iconbtn panel-close"
    data-panel-close title="${CLOSE_LABEL}" aria-label="${CLOSE_LABEL}">${ICON_X}</button>`;

/** The end of a hosted head: the layout menu, or on a phone the X. Both are
 *  always there and the sheet shows one, so a resize needs no repaint. */
export const panelEndHtml = () => `${layoutMenuButtonHtml()}${panelCloseHtml()}`;

const WAITING = "data-chat-waiting";

/** The head a conversation wears while it is still being found (a project's
 *  owner is read before its rail goes up): the way back and the layout menu,
 *  so a single panel is never a pane with no way out of it. */
export const waitingHeadHtml = () =>
  `<section class="rail-panel" ${WAITING}><header class="rail-head">${inboxBackHtml("chat-back")}${projectsBackHtml("chat-back")}${panelEndHtml()}</header></section>`;

/** The stand-in head under `host`, or null once a conversation is there. */
export const waitingHead = (host) => host?.querySelector(`[${WAITING}]`) || null;

/** Agent chats bring their own controls. The plain Agents overview needs
 *  the host's Back button and layout menu just like the loading header. */
const formsItsOwnControls = (head) => ["compact", "single"].includes(head.dataset.chatHeader);

function dress(head, href) {
  if (!head.querySelector(BACK)) {
    head.insertAdjacentHTML("afterbegin", inboxBackHtml("chat-back") + projectsBackHtml("chat-back"));
    head.insertAdjacentHTML("beforeend", endHtml(href));
  }
  const open = head.querySelector(OPEN_IN_PROJECT);
  if (open.getAttribute("href") !== href) open.setAttribute("href", href);
}

/**
 * Dress `head` for the host, or bring the controls it already has up to date.
 *
 * `href` is the conversation's own page, for a press the browser takes (a new
 * tab). `onPage` says the page already stands there, where the link would go
 * nowhere and is put away.
 */
export function standHostedHead(head, { href, onPage }) {
  if (!head) return;
  head.querySelector(`.${PIN_CLASS}`)?.remove();
  if (!formsItsOwnControls(head)) dress(head, href);
  const open = head.querySelector(OPEN_IN_PROJECT);
  if (open) setHidden(open, onPage);
}
