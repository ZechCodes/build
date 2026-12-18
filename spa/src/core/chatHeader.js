import { projectsBackHtml } from "./hostedChatHead.js";
// The head of one agent conversation (#1664, under #1661).
//
// Three forms, picked by where the conversation is standing:
//
//   compact  beside the list: the topic as the title, who it is with and where
//            it works under it, and the way to its page at the far end. No way
//            back and no breadcrumb; the list beside it already says both.
//   single   on a panel of its own: a bar with the way back, the breadcrumb,
//            the layout menu and the way to its page, then the same title and
//            identity under it.
//   plain    a head that is nobody's conversation (the agents overview): one
//            row with a name, as it always was.
//
// The shell (#1667) owns what the three buttons do and wires them by
// delegation: `[data-chat-back]`, `[data-chat-layout-menu]` and
// `[data-chat-open-project]`. This module only emits them.
//
// `.rail-head`, `.rail-who`, `.rail-who-name` and `.rail-who-work` are kept on
// the elements that play those parts: the rail advances a name and a topic in
// place through them (core/agentRail.js `syncPanelTitle`), and the topic is the
// one animated node (core/chatTitleMotion.js).
//
// Pure: values in, HTML out.

import "../styles/chat.css";
import { esc } from "./text.js";
import { harnessIconHtml } from "./harnessIcon.js";
import { railWhoHtml } from "./agentRailRender.js";
import { conversationRoute, hashFromRoute } from "./router.js";
import { ICON_CHEVRON_LEFT, ICON_COLUMNS, ICON_EXTERNAL_LINK, ICON_FOLDERS, ICON_GIT_BRANCH } from "./icons.js";

export const OPEN_IN_PROJECT = "Open in project";
const LAYOUT_MENU = "Inbox layout";
const BACK_TO = "Inbox";

/// What each kind of place says a conversation works in. A kind with no entry
/// here has no scope to name.
const SCOPES = Object.freeze({
  project: { icon: ICON_FOLDERS, label: () => "Project scope" },
  workspace: { icon: ICON_GIT_BRANCH, label: (place) => place.workspaceName || "" },
});

/** Where a conversation works, or null where there is no name to give. */
export function conversationScope(place = {}) {
  const label = SCOPES[place.kind]?.label(place) || "";
  return label ? { kind: place.kind, label } : null;
}

/** The form the shell's layout asks for. A mount the shell says nothing to
 *  (a page's own rail, a test) wears the compact head. */
export const chatHeaderLayout = (context) => (context?.headerLayout?.() === "single" ? "single" : "two-column");

const CRUMBS = Object.freeze({
  project: (place) => [place.projectName],
  workspace: (place) => [place.projectName, place.workspaceName],
});

const pageHref = (place) =>
  hashFromRoute(conversationRoute({
    kind: place.kind, projectId: place.projectId, deviceId: place.deviceId,
    workspaceId: place.workspaceId, agentId: place.agentId,
  }));

/**
 * Everything a head says about where its conversation is, from what the rail
 * knows: the form, the scope, the breadcrumb and the page it opens on.
 *
 * `hosted` is whether the conversation stands apart from its page (the shell's
 * conversation host). Only there is the page somewhere else to go.
 */
export function chatHeadPlace(place) {
  const known = CRUMBS[place.kind];
  return {
    layout: place.layout,
    scope: conversationScope(place),
    crumbs: (known ? known(place) : []).filter(Boolean),
    openHref: place.hosted && known ? pageHref(place) : "",
  };
}

const HEAD_DEFAULTS = Object.freeze({
  layout: "two-column",
  name: "",
  heading: null,
  provider: "",
  /// False on a head that is nobody's conversation.
  identity: true,
  scope: null,
  crumbs: [],
  openHref: "",
  controlsHtml: "",
});

const namedTitleHtml = (name) => `<span class="rail-who-name chat-head-title">${esc(name)}</span>`;
const topicTitleHtml = (heading) =>
  `<span class="rail-who-work chat-head-title${heading.starting ? " rail-who-starting" : ""}">${esc(heading.text)}</span>`;
const identityNameHtml = (name) => `<span class="rail-who-name">${esc(name)}</span>`;

/// A conversation with a topic is titled by it and names its agent beneath; one
/// with none yet is titled by the agent, who is then not named twice.
const TITLED = Object.freeze({
  true: (head) => ({ title: topicTitleHtml(head.heading), name: identityNameHtml(head.name), tip: head.heading.text }),
  false: (head) => ({ title: namedTitleHtml(head.name), name: "", tip: head.name }),
});

function scopeHtml(scope) {
  if (!scope) return "";
  return `<span class="chat-head-scope" data-scope="${esc(scope.kind)}">${SCOPES[scope.kind]?.icon || ""}<span>${esc(scope.label)}</span></span>`;
}

function whoHtml(head) {
  const said = TITLED[Boolean(head.heading?.text)](head);
  return `<span class="rail-who" title="${esc(said.tip)}">${said.title}<span class="chat-head-meta"><span class="chat-head-identity">${harnessIconHtml(head.provider)}${said.name}</span>${scopeHtml(head.scope)}</span></span>`;
}

function openHtml(href) {
  if (!href) return "";
  return `<a class="chat-head-open" data-chat-open-project href="${esc(href)}" title="${OPEN_IN_PROJECT}" aria-label="${OPEN_IN_PROJECT}">${ICON_EXTERNAL_LINK}</a>`;
}

function crumbsHtml(crumbs) {
  if (!crumbs.length) return "";
  const parts = crumbs.map((crumb) => `<span class="chat-head-crumb">${esc(crumb)}</span>`)
    .join('<span class="chat-head-crumb-sep" aria-hidden="true">/</span>');
  return `<span class="chat-head-rule" aria-hidden="true"></span><nav class="chat-head-crumbs" aria-label="Conversation">${parts}</nav>`;
}

const barHtml = (head) => `<div class="chat-head-bar">
    ${projectsBackHtml("chat-head-back")}
    <button type="button" class="chat-head-back" data-chat-back aria-label="Back to Inbox">${ICON_CHEVRON_LEFT}<span>${BACK_TO}</span></button>
    ${crumbsHtml(head.crumbs)}
    <button type="button" class="chat-head-layout" data-chat-layout-menu aria-haspopup="menu" aria-expanded="false" title="${LAYOUT_MENU}" aria-label="${LAYOUT_MENU}">${ICON_COLUMNS}</button>
    ${openHtml(head.openHref)}
  </div>`;

const FORMS = Object.freeze({
  plain: (head) => `${railWhoHtml(head.name, null)}${head.controlsHtml}`,
  compact: (head) => `${projectsBackHtml("chat-head-back")}${whoHtml(head)}${head.controlsHtml}${openHtml(head.openHref)}`,
  single: (head) => `${barHtml(head)}${whoHtml(head)}${head.controlsHtml}`,
});

const LAYOUT_FORMS = Object.freeze({ single: "single" });

const formOf = (head) => (head.identity ? LAYOUT_FORMS[head.layout] || "compact" : "plain");

/** One conversation's head. */
export function chatHeaderHtml(given = {}) {
  const head = { ...HEAD_DEFAULTS, ...given };
  const form = formOf(head);
  // One class, as the panel's column has always named it; the form is an attribute.
  return `<div class="rail-head" data-chat-header="${form}">${FORMS[form](head)}</div>`;
}
