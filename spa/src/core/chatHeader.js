// The head of one agent conversation (#1664, under #1661).
//
// Hosted conversations share a navigation and action bar above their identity.
// A rail mounted on its own page keeps the compact title and controls row.
// `.rail-head`, `.rail-who`, `.rail-who-name` and `.rail-who-work` are kept on
// the elements that play those parts: the rail advances a name and a topic in
// place through them (core/agentRail.js `syncPanelTitle`), and the topic is the
// one animated node (core/chatTitleMotion.js).
//
import "../styles/chat.css";
import { esc } from "./text.js";
import { harnessIconHtml } from "./harnessIcon.js";
import { railWhoHtml } from "./agentRailRender.js";
import { conversationRoute, hashFromRoute } from "./router.js";
import { inboxBackHtml, panelEndHtml, projectsBackHtml } from "./hostedChatHead.js";
import { ICON_FOLDERS, ICON_GIT_BRANCH } from "./icons.js";

const projectPageHref = (place) =>
  hashFromRoute({ name: "project", projectId: place.projectId, ...(place.deviceId ? { deviceId: place.deviceId } : null) });

/// The conversation's own page — its workspace, or its project — with this
/// agent open on it: where the scope line under the title goes.
const conversationPageHref = (place) =>
  hashFromRoute(conversationRoute({
    kind: place.kind, projectId: place.projectId, deviceId: place.deviceId,
    workspaceId: place.workspaceId, agentId: place.agentId,
  }));

/// What each kind of place says a conversation works in, and the word a screen
/// reader hears before its name. A kind with no entry here has no scope to name.
const SCOPES = Object.freeze({
  project: { icon: ICON_FOLDERS, noun: "project", label: (place) => place.projectName || "" },
  workspace: { icon: ICON_GIT_BRANCH, noun: "workspace", label: (place) => place.workspaceName || "" },
});

/** Where a conversation works, as a way to its page, or null where there is no
 *  name to give. */
export function conversationScope(place = {}) {
  const label = SCOPES[place.kind]?.label(place) || "";
  return label ? { kind: place.kind, label, href: conversationPageHref(place) } : null;
}

/** The form the shell's layout asks for. A mount the shell says nothing to
 *  (a page's own rail, a test) wears the compact head. */
export const chatHeaderLayout = (context) => (context?.headerLayout?.() === "single" ? "single" : "two-column");

/** The project a hosted bar names, or null until its name is known. */
const projectOf = (place) =>
  (SCOPES[place.kind] && place.projectName ? { name: place.projectName, href: projectPageHref(place) } : null);

/**
 * Everything a head says about where its conversation is, from what the rail
 * knows: the form, the scope under the title and the project the bar names.
 *
 * `hosted` is whether the conversation stands apart from its page (the shell's
 * conversation host). Only there does the head carry a bar.
 */
export function chatHeadPlace(place) {
  return {
    layout: place.layout,
    hosted: Boolean(place.hosted),
    scope: conversationScope(place),
    project: projectOf(place),
  };
}

const HEAD_DEFAULTS = Object.freeze({
  layout: "two-column",
  hosted: false,
  name: "",
  heading: null,
  provider: "",
  /// False on a head that is nobody's conversation.
  identity: true,
  scope: null,
  project: null,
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

/** A link the conversation host answers by moving the page (core/conversationHost.js);
 *  on a page's own rail it is an ordinary link. */
export const CHAT_HEAD_LINK = "data-chat-head-link";

const goToLabel = (noun, name) => `Go to ${noun} ${name}`;

function scopeHtml(scope) {
  if (!scope) return "";
  const { icon, noun } = SCOPES[scope.kind];
  const label = esc(goToLabel(noun, scope.label));
  return `<a class="chat-head-scope" data-scope="${esc(scope.kind)}" ${CHAT_HEAD_LINK} href="${esc(scope.href)}"
    title="${label}" aria-label="${label}">${icon}<span>${esc(scope.label)}</span></a>`;
}

const deviceLabel = (name) => `Device: ${name}`;

/** The compact chip naming the device a conversation is on, after its
 *  project's name. Empty when there is no name to give. */
export const deviceChipHtml = (name) => (name
  ? `<span class="chat-head-device" title="${esc(deviceLabel(name))}">${esc(name)}</span>` : "");

/** Name the device on the bar's chip, or put the chip away while its name is
 *  not known. */
export function syncChatHeaderDevice(panel, name) {
  const device = panel?.querySelector(".chat-head-device");
  if (!device || device.textContent === name) return;
  device.textContent = name;
  device.hidden = !name;
  if (name) device.title = deviceLabel(name);
  else device.removeAttribute("title");
}

function whoHtml(head) {
  const said = TITLED[Boolean(head.heading?.text)](head);
  return `<span class="rail-who" title="${esc(said.tip)}">${said.title}<span class="chat-head-meta"><span class="chat-head-identity">${harnessIconHtml(head.provider)}${said.name}</span>${scopeHtml(head.scope)}</span></span>`;
}

/** The project the conversation lives in, then the machine it runs on. */
function crumbsHtml(project) {
  if (!project) return "";
  const label = esc(goToLabel("project", project.name));
  return `<span class="chat-head-rule" data-chat-single aria-hidden="true"></span><nav class="chat-head-crumbs" aria-label="Conversation"><a class="chat-head-crumb chat-head-project" ${CHAT_HEAD_LINK} href="${esc(project.href)}" title="${label}" aria-label="${label}">${esc(project.name)}</a><span class="chat-head-device" hidden></span></nav>`;
}

const barHtml = (head) => `<div class="chat-head-bar">
    ${inboxBackHtml("chat-head-back", "data-chat-back data-chat-single")}
    ${projectsBackHtml("chat-head-back")}
    ${crumbsHtml(head.project)}
    <div class="chat-head-actions" data-chat-head-actions>
      ${head.controlsHtml}${panelEndHtml()}
    </div>
  </div>`;

export const chatHeaderForm = (layout) => (layout === "single" ? "single" : "compact");

/** One conversation's head. */
export function chatHeaderHtml(given = {}) {
  const head = { ...HEAD_DEFAULTS, ...given };
  if (!head.identity) return `<div class="rail-head" data-chat-header="plain">${railWhoHtml(head.name, null)}${head.controlsHtml}</div>`;
  const form = chatHeaderForm(head.layout);
  const content = head.hosted ? barHtml(head) + whoHtml(head) : whoHtml(head) + head.controlsHtml;
  return `<div class="rail-head" data-chat-header="${form}"${head.hosted ? " data-hosted-chat-head" : ""}>${content}</div>`;
}
