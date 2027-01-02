// The one place a conversation is read (#1661): the detail pane of the side
// panel, whichever page stands behind it.
//
// A row of the list opens here. An agent's chat is the shell's (`core/shell.js`
// stands the rail in `#agent-rail`); a task's discussion is the task chat's,
// mounted in `#task-chat`, one per chosen task. Opening either leaves the page
// alone: only its links and Open in project move it. Back turns the single
// panel to the list and keeps the conversation mounted, so its draft and scroll
// are there when the reader returns.

import { notifyEach } from "./notifyEach.js";
import { closeAttachmentLightboxes } from "./threadAttachmentLightbox.js";
import { go } from "../app.js";
import { $ } from "../dom.js";
import { mountArchivedProjectLock } from "./archivedProjectView.js";
import { routeProjectKey } from "./deviceKey.js";
import { followBackBadges } from "./backBadge.js";
import { CHAT_SIDE, setFocusedSide } from "./focusedSide.js";
import { CHAT_HEAD_LINK } from "./chatHeader.js";
import { CHAT_ROW, chatRowKey, TASK_ROW, taskConversationKey } from "./inboxConversations.js";
import { panelEndHtml } from "./hostedChatHead.js";
import {
  layoutState, panelCoversPage, paneShown, revealFace, setConversationShown, setPanelOpen, subscribeLayout,
} from "./layoutController.js";
import { routeFromHash } from "./router.js";
import { chosenChat, collapseChatOverPage, openChatRoute, releaseChat, showChatWhenStood, subscribeChat } from "./shell.js";
import { surfaceContext } from "./surfaceContext.js";
import { mountTaskChat as builtInTaskChat } from "./taskChat.js";
import { subscribeFeed } from "./taskFeed.js";

/** Chromium refuses `focus()` for a frame or two after an ancestor stops being
 *  inert, so a move of focus is asked again each frame until it lands. */
const FOCUS_FRAMES = 12;
const FOCUSABLE = "button:not([disabled]), a[href], textarea:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex='-1'])";
const LIST_ROWS = "#inbox-list [data-conversation-key], #inbox-list .conversation-row[data-key]";

let host = null; // { element, mountTaskChat, navigate, stop }
let listReturn = null;
let task = null; // { key, row, chat, snapshot, header, stopFeed }
let toldKey = null;
let toldOrigin = null;
let focusIntent = 0;
// Focus resting on the panel itself until its conversation has somewhere to
// put it: a project's rail stands up only once its owner is read from the
// cache, and a rail paints its composer after its head. Watched while it lasts.
let parked = null;
/** The face that filled a phone at the last sync, or null (followCover). */
let covering = null;
const listeners = new Set();

const headerFor = () => (layoutState().effective === "two" ? "compact" : "single");
const detailShown = () => paneShown("detail");
const singlePanel = () => layoutState().effective !== "two";

function shownKind() {
  if (task) return "task";
  return chosenChat() ? "agent" : "none";
}

/** The key of the chosen conversation's row in the list, or null for none. */
export function selectedConversationKey() {
  if (task) return task.key;
  const chosen = chosenChat();
  const projectKey = chosen?.agentId ? routeProjectKey(chosen.route) : null;
  return projectKey ? chatRowKey(projectKey, chosen.agentId) : null;
}

/** The row of the task whose discussion is open, or null. */
export const selectedTask = () => task?.row ?? null;

/** The device the chosen conversation is on, and its task or its agent, or null. */
export function selectedChatPlace() {
  if (task) return { kind: "task", deviceId: task.row.deviceId, taskId: task.row.taskId };
  const chosen = chosenChat();
  return chosen?.agentId ? { kind: "agent", deviceId: chosen.route.deviceId, agentId: chosen.agentId } : null;
}

/** The scoped Projects control that opened the chosen conversation. */
export function selectedProjectsOrigin() {
  return (task ? task.projectOrigin : chosenChat()?.projectOrigin) ?? null;
}

/** `listener()` whenever the chosen conversation or its Projects origin changes. */
export function subscribeConversation(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function tellListeners() {
  const key = selectedConversationKey();
  const origin = selectedProjectsOrigin();
  if (key === toldKey && origin === toldOrigin) return;
  toldKey = key;
  toldOrigin = origin;
  notifyEach(listeners);
}

function fillTaskHeaderSlot() {
  const slot = $("#task-chat")?.querySelector("[data-task-chat-header-slot]");
  if (slot && !slot.firstElementChild) slot.innerHTML = panelEndHtml();
}

function followTaskHeader() {
  const header = headerFor();
  if (!task || task.header === header) return;
  task.header = header;
  task.chat.setHeader(header);
}

const COVER_FOCUS = { list: () => focusList(null), detail: focusDetail };

/** A face that comes to fill a phone takes focus from what it covers, the page
 *  or the other face: whatever focus was on there, or was about to return to,
 *  is inert. */
function followCover() {
  const covers = panelCoversPage() ? layoutState().face : null;
  if (covers && covers !== covering && !$("#side-panel")?.contains(document.activeElement)) COVER_FOCUS[covers]();
  covering = covers;
}

/** Bring the host in line with the layout and with what is chosen. An agent
 *  conversation asked for anywhere (a link, a notification) takes the pane
 *  from a task's discussion. */
function sync() {
  if (!host) return;
  if (task && chosenChat()) dropTask();
  host.element.dataset.header = headerFor();
  host.element.dataset.conversation = shownKind();
  setConversationShown(shownKind() !== "none");
  followCover();
  host.element.toggleAttribute("data-from-projects", Boolean(selectedProjectsOrigin()));
  followTaskHeader();
  // The task stays mounted on Back. Stop reads as soon as its pane is
  // inert and reconsider visible comments when the pane returns.
  if (task && task.visible !== detailShown()) {
    task.visible = detailShown();
    task.chat.visibilityChanged();
  }
  tellListeners();
}

/** Focus is nowhere the reader put it: refused (the body) or parked on the panel. */
const focusAdrift = () => [null, document.body, host.element].includes(document.activeElement);

/** Ask for focus until it lands or a later move replaces this one, so a
 *  reversed navigation never has an old pane take focus back. A reader who
 *  put focus somewhere meanwhile keeps it. */
function moveFocus(attempt, landed) {
  focusIntent += 1;
  unpark();
  const intent = focusIntent;
  const ask = (framesLeft) => {
    if (intent !== focusIntent || !host) return;
    attempt();
    if (landed() || framesLeft === 0) return;
    requestAnimationFrame(() => host && focusAdrift() && ask(framesLeft - 1));
  };
  ask(FOCUS_FRAMES);
}

const focusQuietly = (element) => element?.focus({ preventScroll: true });
// A touch keyboard would cover the conversation the reader just opened: there
// focus goes to the pane, and the composer waits to be tapped.
const typesOnGlass = () => Boolean(window.matchMedia?.("(pointer: coarse)").matches);
/** The agent's composer. Never a control of the head: the rail repaints its
 *  head as it stands up, and focus put there would fall off the page with it.
 *  Nor an alert's answer, which stands above the composer. While there is
 *  nothing to type in, focus waits on the panel. */
const agentFocusTarget = () => [...($("#agent-rail")?.querySelectorAll("textarea:not([disabled])") || [])]
  .find((field) => !field.closest("[data-alert-panel]"));

const DETAIL_FOCUS = {
  task: () => task.chat.focusComposer(),
  agent: () => focusQuietly(agentFocusTarget()),
  none: () => {},
};

/** Into the conversation; onto the panel itself while nothing in it can take
 *  focus yet, so focus never stays behind on a row that has gone inert. */
function focusDetail() {
  const onGlass = typesOnGlass();
  const inside = () => host.element.contains(document.activeElement);
  moveFocus(() => {
    if (!onGlass) DETAIL_FOCUS[shownKind()]();
    if (!inside()) focusQuietly(host.element);
    if (!onGlass && document.activeElement === host.element) park();
  }, () => inside() && !parked);
}

/** Put the reader in the open conversation. */
export const focusConversation = () => { if (host) focusDetail(); };

function park() {
  if (parked) return;
  parked = new MutationObserver(promoteParkedFocus);
  parked.observe(host.element, { childList: true, subtree: true });
}

function unpark() {
  parked?.disconnect();
  parked = null;
}

/** The conversation changed under parked focus: it may have a composer now.
 *  A reader who took focus elsewhere meanwhile keeps it. */
function promoteParkedFocus() {
  if (document.activeElement === host?.element) DETAIL_FOCUS[shownKind()]();
  if (document.activeElement !== host?.element) unpark();
}

const rowKeyOf = (row) => row.dataset.conversationKey ?? row.dataset.key;

/** The row's control: the list draws a row as a box around its button. */
const rowControl = (row) => (row.matches(FOCUSABLE) ? row : row.querySelector(FOCUSABLE));

function listTarget(key) {
  const row = [...document.querySelectorAll(LIST_ROWS)].find((candidate) => rowKeyOf(candidate) === key);
  return (row && rowControl(row)) || $("#inbox-rail")?.querySelector(FOCUSABLE);
}

function projectsTarget({ projectKey, key }) {
  const group = [...document.querySelectorAll("#inbox-list [data-inbox-group]")]
    .find(node => node.dataset.inboxGroup === `project:${projectKey}`);
  if (!group) return null;
  const row = [...group.querySelectorAll("[data-conversation-key]")].find(node => rowKeyOf(node) === key);
  return row || group.querySelector(".conversation-heading");
}

function focusList(origin) {
  const key = selectedConversationKey();
  const target = () => (origin && projectsTarget(origin)) || listTarget(key);
  moveFocus(() => focusQuietly(target()), () => Boolean($("#inbox-rail")?.contains(document.activeElement)));
}

export function clearConversation() {
  dropTask();
  focusIntent += 1;
  unpark();
  listReturn = null;
  closeAttachmentLightboxes();
  // A single panel on the empty detail face has no Back button. Keep
  // the Inbox (including its space bar) reachable when its chat leaves.
  if (detailShown() && !paneShown("list")) revealFace("list", { still: true });
  sync();
}

function dropTask() {
  if (!task) return;
  const leaving = task;
  task = null;
  leaving.stopFeed();
  leaving.lock.dispose();
  leaving.chat.dispose();
}

function mountTask(row, context, projectOrigin) {
  dropTask();
  releaseChat({ preserveRoute: Boolean(projectOrigin) });
  // The discussion refuses changes while its own project is archived, whatever
  // page stands beside it.
  const lock = mountArchivedProjectLock($("#task-chat"), {
    deviceId: row.deviceId, projectId: row.projectId, onArchiveChanged: () => task?.chat.feedMoved(),
  });
  const mounted = { key: row.key, row, projectOrigin, chat: null, snapshot: null, header: headerFor(), visible: detailShown(), stopFeed: null, lock };
  mounted.stopFeed = subscribeFeed((snapshot) => {
    mounted.snapshot = snapshot;
    mounted.chat?.feedMoved();
  });
  mounted.chat = host.mountTaskChat($("#task-chat"), {
    deviceId: row.deviceId,
    projectId: row.projectId,
    projectKey: row.projectKey,
    taskId: row.taskId,
    callRpc: context.rpc,
    writeOperations: context.writeOperations,
    feed: () => mounted.snapshot,
    header: mounted.header,
    hosted: true,
    shown: detailShown,
    readOnly: lock.readOnly,
    onBack: closeConversation,
    onOpenInProject: openInProject,
    navigate: openInProject,
    catalog: () => context.modelCatalog(),
    refreshCatalog: () => context.refreshModelCatalog(),
  });
  task = mounted;
  fillTaskHeaderSlot();
}

function openTask(row, projectOrigin) {
  const context = host.mountTaskChat && surfaceContext(row);
  if (!context) return projectOrigin ? false : host.navigate(row.route);
  if (task?.key === row.key && task.row.projectKey === row.projectKey) task.projectOrigin = projectOrigin;
  else mountTask(row, context, projectOrigin);
  setFocusedSide(CHAT_SIDE);
  revealFace("detail");
  return true;
}

function openAgent(row, projectOrigin) {
  if (!projectOrigin) dropTask();
  const opened = openChatRoute(row.route, { projectOrigin });
  return opened || (!projectOrigin && host.navigate(row.route));
}

const originWithScroll = (origin) => origin && { ...origin, scrollTop: $("#inbox-list")?.scrollTop ?? 0 };

/**
 * Open a row of the list. The page behind stays where it is.
 *
 * On a single panel focus follows into the conversation unless `focus` is
 * false; side by side it stays on the list, which is still there to walk.
 * Returns true, or the outcome of the page navigation where a row has no
 * conversation to stand here (its machine is unknown, or no task chat is built).
 */
function captureListReturn() {
  const scroll = $("#inbox-list > .inbox-scroll");
  return { scroll, top: scroll?.scrollTop };
}

export function openConversation(row, { focus = true, projectOrigin = null } = {}) {
  if (!host || !row) return false;
  const origin = originWithScroll(projectOrigin);
  const restore = captureListReturn();
  const opened = (row.kind === CHAT_ROW ? openAgent : openTask)(row, origin);
  if (opened !== true) return opened;
  closeAttachmentLightboxes();
  listReturn = restore;
  sync();
  if (focus && singlePanel()) focusDetail();
  return true;
}

/**
 * Go to the page a conversation belongs to and show the conversation there.
 *
 * The page opens it as it stands, so the move cannot put the panel away again.
 * `navigate` is app.js `go`: a leave guard that refuses changes nothing.
 */
export function openConversationPage(route, navigate) {
  const restore = captureListReturn();
  const shown = () => {
    listReturn = restore;
    sync();
    focusDetail();
  };
  return navigate(route, { newEntry: true, beforeCommit: () => { showChatWhenStood(route, shown); } });
}

/** Back: the list again, on the row the reader came from. The conversation
 *  stays chosen and mounted. */
export function closeConversation() {
  if (!host) return;
  const origin = selectedProjectsOrigin();
  if (origin) host.showProjects();
  revealFace("list");
  const list = $("#inbox-list");
  if (origin && list) list.scrollTop = origin.scrollTop;
  const { scroll, top } = listReturn || {};
  listReturn = null;
  if (scroll?.isConnected) scroll.scrollTop = top;
  focusList(origin);
}

/** Move the page, then put a floating panel away so the page is in view. */
function openInProject(route) {
  const settle = (accepted) => {
    if (accepted) collapseChatOverPage();
    return accepted;
  };
  const navigation = host.navigate(route);
  return navigation instanceof Promise ? navigation.then(settle) : settle(navigation);
}

/** The phone's X: the panel goes away and the chat stays as it was, for the
 *  opener to bring back. */
const closePanel = () => setPanelOpen(false, { restoreFocus: true });

/** The head's project and scope names are links to their pages. */
const followHeadLink = (link) => openInProject(routeFromHash(link.getAttribute("href")));

// A sub-task link stays in the task chat. A task link from an agent opens
// the page, where alertWanted already scrolled if the address is unchanged.
function followAlertSource(link) {
  if (link.dataset.alertDestination === "chat") {
    const route = routeFromHash(link.hash);
    const { deviceId, projectId, taskId } = route;
    const row = { kind: TASK_ROW, deviceId, projectId, taskId, projectKey: routeProjectKey(route), route };
    return openConversation({ ...row, key: taskConversationKey(row) });
  }
  if (link.hash === location.hash) collapseChatOverPage();
  else followHeadLink(link);
}

const HEADER_ACTIONS = [
  ["[data-chat-back], [data-projects-back]", closeConversation],
  ["[data-panel-close]", closePanel],
  [`[${CHAT_HEAD_LINK}]`, followHeadLink],
  ["[data-alert-source]", followAlertSource],
];
// A modified press on a link is the browser's: a new tab, a new window.
const plainPress = (event) => event.button === 0 && !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);

function onHeaderPress(event) {
  if (!plainPress(event)) return;
  for (const [selector, act] of HEADER_ACTIONS) {
    const control = event.target.closest?.(selector);
    if (!control) continue;
    event.preventDefault();
    act(control);
    return;
  }
}

/**
 * Stand the host on `#conversation-host`. Returns the way out.
 *
 * `mountTaskChat` and `navigate` are the task chat and the router; a test
 * passes its own.
 */
export function initConversationHost({ mountTaskChat = builtInTaskChat, navigate = go, showProjects = () => {} } = {}) {
  const element = $("#conversation-host");
  if (!element) return () => {};
  element.tabIndex = -1;
  element.addEventListener("click", onHeaderPress);
  const stops = [subscribeLayout(sync), subscribeChat(sync), followBackBadges(element)];
  host = { element, mountTaskChat, navigate, showProjects };
  sync();
  return () => {
    dropTask();
    unpark();
    for (const stop of stops) stop();
    element.removeEventListener("click", onHeaderPress);
    host = null;
    listReturn = null;
    covering = null;
    setConversationShown(false);
    toldKey = null;
    toldOrigin = null;
    listeners.clear();
  };
}
