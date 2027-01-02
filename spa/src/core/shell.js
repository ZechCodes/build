import { takeEnvironmentSecretNavigation } from "./environmentSecretNavigation.js";
// The shell's own parts: the conversation rail and the console region.
//
// The shell is one thing, mounted once. index.html carries its regions and they
// are never torn down; core/toolbar.js repaints the bar from the route. This
// file is the other half — what goes INSIDE #agent-rail (the conversation
// host's agent chat, core/conversationHost.js) and #console-region —
// and it is here rather than in the pages for one reason: a page that mounts
// its own rail is a page that can forget one, and one did. The tracker's task
// page (views/trackerTaskView.js) mounted none, so opening a task on a phone
// lost the bubble strip and left the bar holding nothing but the status dot.
//
// So a route declares what it stands on, in the table below, and the shell
// mounts it. A page reads the selection handle it must share with its own body
// (`shellSelection`) and refines the one fact only it can know
// (`refineShell`); it never mounts a shell part and it never disposes one.
// A new page gets a rail whether or not anybody remembered to give it one.
//
// Keyed, so a navigation that does not change WHICH conversation is on screen
// does not remount: a project page's Workspaces ⇄ Tasks, a workspace's
// directory tabs, a legacy task URL and the tracker's URL for the same task
// all leave the strip exactly where it was — which is the whole of what the
// reader sees when the page swaps inside the shell.

import { $ } from "../dom.js";
import { App, replaceChatSelection, setChatAgentView } from "../app.js";
import { notifyEach } from "./notifyEach.js";
import { mountAgentRail } from "./agentRail.js";
import { mountArchivedProjectLock } from "./archivedProjectView.js";
import { waitingHead, waitingHeadHtml } from "./hostedChatHead.js";
import { CHAT_SIDE, PAGE_SIDE, setFocusedSide } from "./focusedSide.js";
import { layoutFloats, layoutState, paneShown, revealFace, setPanelOpen, subscribeLayout } from "./layoutController.js";
import { mountConsole } from "./console.js";
import { createAgentSelection } from "./agentSelection.js";
import { surfaceContext } from "./surfaceContext.js";
import { canAnswer, onDeviceStateChanged, whenGreeted } from "./deviceContexts.js";
import { deviceKey } from "./deviceKey.js";
import { chatPlaceOf, hashFromRoute, hasChatPlace, routeFromHash, sameChatHost } from "./router.js";
import { secretInventoryEditor } from "./secretEditDialog.js";
import { isProjectSettings } from "./projectSettingsRoute.js";
import { notifyError } from "./notify.js";
import { readCached, subscribeCache } from "./localCache.js";

/**
 * What each route stands on: the conversation its rail is of, the console's
 * address, and the key that says whether two routes are the same standing.
 *
 * A route that cannot name its work item yet — a workspace link with no
 * workspace, a project link with no project — answers nothing, and the shell
 * stands the reader nowhere rather than on a rail addressed at undefined.
 *
 * The device and the agent a URL names are added by `shellPartsForRoute` for
 * every kind at once, so no entry here can omit them.
 */
const STANDING = {
  workspace: (route) =>
    route.workspaceId &&
    route.projectId && {
      key: `workspace:${route.workspaceId}`,
      // The project's agent is a bubble above the line here, not the thing the
      // page stands on. A rail that minted one to paint that bubble would give
      // every workspace page a project agent, a scratch directory and a run
      // nobody asked for; the press that opens it mints it (core/agentRail.js).
      mintsProjectConversation: false,
      rail: {
        kind: "workspace",
        workspaceId: route.workspaceId,
        projectId: route.projectId,
        projectAgent: { projectId: route.projectId },
      },
      // The console is the WORKSPACE's, not a directory's: moving between
      // directories or refs never replaces the sessions it is holding, which is
      // why no sourceId reaches it and why the key ignores one too.
      console: { kind: "workspace", workspaceId: route.workspaceId },
    },

  // A task of the tracker stands on the PROJECT's conversation, not on one of
  // its own. A tracker task has none: the agents its page names are workspace
  // agents it can be assigned to, and `kind: "task"` addresses the legacy
  // multi-stage task record, which a tracker task id is not. So the
  // project's agent stays beside a task of the project exactly as it is
  // beside the project page — which is also why opening a task from the
  // Tasks tab leaves the strip alone: same standing, same key.
  trackerTask: (route) => projectStanding(route),
  project: (route) => projectStanding(route),

  // The legacy task page is the one that does carry a conversation of its own.
  task: (route) =>
    route.id && {
      key: `task:${route.id}`,
      mintsProjectConversation: false,
      rail: { kind: "task", projectId: route.projectId || null, taskId: route.id },
      console: { kind: "task", projectId: route.projectId || null, taskId: route.id },
    },

  branch: (route) =>
    route.projectId &&
    route.branch && {
      key: `branch:${route.projectId}:${route.branch}`,
      mintsProjectConversation: false,
      rail: { kind: "branch", projectId: route.projectId, branch: route.branch },
      console: { kind: "branch", projectId: route.projectId, branch: route.branch },
    },
};

/**
 * Standing in a project: the project's own agent, on the owner its conversation
 * has. The one standing whose owner is not known from the route alone, so the
 * shell finds it before the rail goes up (`standProjectRail` below).
 *
 * No `projectAgent`, deliberately. That field asks the rail for a second half —
 * the project's bubble above a line, with the agents of the thing you are
 * standing IN below it (core/agentRailModel.js `underTheProject`). A page
 * standing on the project's own conversation has no such second thing, so both
 * halves came out as that same conversation: the project's agent drawn twice,
 * once above the line and once below. It is the workspace page's shape, and
 * only the workspace page's.
 */
const projectStanding = (route) =>
  route.projectId && {
    key: `project:${deviceKey(route.deviceId, route.projectId)}`,
    mintsProjectConversation: true,
    rail: { kind: "project", projectId: route.projectId },
    console: { kind: "project", projectId: route.projectId, sourceId: route.sourceId },
  };

/**
 * What the shell shows for a route — or null where the route is not a place
 * with a conversation at all.
 *
 * The inbox, a capture's decision, the holding screen a legacy link waits on
 * and the settings routes are all deliberately nowhere: there is no work item
 * to converse with, and an empty strip is the honest answer. The bar, the
 * regions and the inbox rail are still there; only the bubbles are not.
 */
export function shellPartsForRoute(route = {}) {
  const parts = STANDING[route.name]?.(route);
  if (!parts) return null;
  const deviceId = route.deviceId || null;
  return {
    key: parts.key,
    mintsProjectConversation: parts.mintsProjectConversation,
    // The agent a conversation link names (`?agent=…`, core/router.js): the
    // rail comes up standing on it, whichever kind of page it landed on.
    // Every opening, including notifications, starts at the unread line.
    rail: {
      ...parts.rail, deviceId, openAgentId: route.agent || null, addingAgent: route.newAgent === true,
      ...(route.agentView ? { agentView: route.agentView } : {}),
      landOnLatest: false,
    },
    console: parts.console ? { ...parts.console, deviceId } : null,
  };
}

// What the page stands on, and what the conversation host stands on. They are
// two things since #1661: a conversation opens without moving the page, and the
// page moves without closing the conversation. `key` is null where a route
// stands nowhere — the page's selection is still minted, because a page may
// share one with its body whether or not there is a conversation beside it.
let page = null;
// The one conversation rail. Until the reader chooses a conversation it follows
// the page, unseen, so the page's body still shares a selection with it; once
// chosen it stays where it was put until something asks for another.
let chat = null;
// Invalidates an async mint: a move while `project.ensure_conversation` is in
// flight must not stand a rail up on the project the conversation has left.
let generation = 0;
const chatListeners = new Set();
let stopLayoutWatch = null;

const standsOn = (held, { context, key }) => Boolean(key && held?.key === key && held.context === context);
const chatStandsOn = (standing) => standsOn(chat, standing);
const chatIsOnPage = () => Boolean(page && chatStandsOn(page));
const chatBindsRoute = () => chatIsOnPage() && !chat.preservePageRoute;

/** The handle the rail and the page's own body both read, so a surface's polls
 *  and its review comments name the agent whose conversation is open. Minted by
 *  the shell, and shared only while the conversation is the page's own. */
export function shellSelection() {
  return page ? page.selection : createAgentSelection();
}

/** Initial project chrome comes from cache. The task scroller can measure as
 *  soon as its console size and the project conversation's owner are known. */
export function taskShellLayoutReady() {
  if (!page?.console?.ready) return null;
  return Promise.all([page.console.ready, chatIsOnPage() ? chat.projectRailReady : undefined]);
}

/** Whether the reader is looking at the conversation: one they chose, on the
 *  detail pane while it is on screen. A rail following the page is not seen. */
export const chatIsShown = () => Boolean(chat?.chosen) && paneShown("detail");

/** The conversation the reader chose, as the route that opens it, or null. */
export function chosenChat() {
  if (!chat?.chosen || !stoodAt) return null;
  return { route: routeFromHash(stoodAt), agentId: chat.selection.get() || stoodAgent, projectOrigin: chat.projectOrigin,
    preservePageRoute: Boolean(chat.preservePageRoute) };
}

/** How much of the page the console takes: "collapsed", "half", "full", or
 *  nothing where the page has none. */
export const consoleSizeShown = () => $("#console-region")?.dataset.size;

/** `listener()` whenever the chosen conversation or its visibility may have changed. */
export function subscribeChat(listener) {
  chatListeners.add(listener);
  return () => chatListeners.delete(listener);
}

function chatChanged() {
  chat?.rail?.hostChanged?.();
  notifyEach(chatListeners);
}

function watchLayout() {
  stopLayoutWatch ??= subscribeLayout(chatChanged);
}

/**
 * Stand the shell on a route: mount what it says, keep what is already right.
 *
 * Called by `render()` BEFORE the page paints, so the page can read the
 * selection it has to share. Returns that selection.
 */
export function standShell(route) {
  watchLayout();
  const asked = { fromNotification: takeNotificationOpen() };
  const awaited = takeAwaitedChat(route);
  const keepsPanel = takeKeptPanel(route);
  asked.awaited = Boolean(awaited);
  const parts = shellPartsForRoute(route);
  // The rail and the console page what they show out of the records, so they
  // stand beside a surface whether or not its machine can answer, exactly as
  // the surface does (core/surfaceContext.js). Only a machine nothing here has
  // ever held stands the reader nowhere; the page names it (core/deviceNotice.js).
  const standing = shellStanding(route, parts);
  asked.secretIntent = parts && takeEnvironmentSecretNavigation(parts.rail);
  if (asked.secretIntent) parts.rail.secretEnvironmentIntent = asked.secretIntent.environmentId;
  const arriving = chat === null && pageAt === null;
  const moved = pageMoved(route);
  const opens = opensChat(route, standing, asked, moved);
  const pageChanged = standPage(parts, standing);
  standChat(route, parts, standing, { ...asked, pageChanged, opens });
  turnTo({ opens, moved });
  if (opens) revealFace("detail", { still: arriving });
  else if (moved && !keepsPanel) collapseChatOverPage();
  chatChanged();
  if (opens) awaited?.onShown?.();
  return page.selection;
}

/** The reader is on what they last asked for: the chat a stand brought forward,
 *  or the page they moved to. */
function turnTo({ opens, moved }) {
  if (opens) setFocusedSide(CHAT_SIDE);
  else if (moved) setFocusedSide(PAGE_SIDE);
}

/** The page's own parts: its console, the facts it refines, its selection. */
function standPage(parts, standing) {
  if (standsOn(page, standing)) return false;
  page?.console?.dispose?.();
  page = {
    ...standing, late: {}, console: null,
    selection: !chat?.preservePageRoute && chatStandsOn(standing) ? chat.selection : createAgentSelection(),
  };
  if (standing.key && parts.console) {
    page.console = mountConsole($("#console-region"), {
      ...parts.console, call: standing.context.rpc, cacheScope: standing.context.cacheScope,
    });
  }
  return true;
}

/** Whether the route itself asks for a conversation, rather than a page. */
const asksForChat = (route, asked) => Boolean(insistsOnChat(asked) || hasChatPlace(route));

const samePlace = (left, right) => (left.agent || null) === (right.agent || null)
  && (left.agentView || null) === (right.agentView || null) && Boolean(left.newAgent) === Boolean(right.newAgent);

/** Asked for outright, so it comes forward even when it is already up. */
const insistsOnChat = (asked) => asked.fromNotification || asked.secretIntent || asked.awaited;

/** Whether this stand brings a conversation forward: a notification, a secrets
 *  link, a choice awaiting its page, or a link naming a conversation other than
 *  the one already up. The same link painting again (a tab change carries it)
 *  opens nothing. */
function opensChat(route, standing, asked, moved) {
  if (!standing.key || !asksForChat(route, asked)) return false;
  if (insistsOnChat(asked)) return true;
  if (chat?.preservePageRoute && !moved) return false;
  return !(chatStandsOn(standing) && stoodAt && samePlace(route, routeFromHash(stoodAt)));
}

function standOverPanelChat(route, parts, standing, asked) {
  if (!chat?.chosen || !chat.preservePageRoute) return false;
  if (asked.opens) {
    moveChat(route, parts, standing, { ...asked, pageChanged: false });
    chat.chosen = true;
  }
  return true;
}

/** A chosen conversation stays until the route explicitly opens another. */
function standChat(route, parts, standing, asked) {
  if (standOverPanelChat(route, parts, standing, asked)) return;
  const asks = Boolean(standing.key) && asksForChat(route, asked);
  if (chatStandsOn(standing)) keepStandingChat(route, parts, standing.context, asked);
  else if (asks || !chat?.chosen) moveChat(route, parts, standing, asked);
  if (chat && asks) chat.chosen = true;
}

function keepStandingChat(route, parts, context, asked) {
  const reopensAgent = reopenAgentOnStand(route, asked.fromNotification);
  const kept = !asked.secretIntent && !asked.fromNotification && keepChatSubview(route, parts.rail);
  stoodAt = hashFromRoute(route);
  if (!kept) reconcileStandingRail(parts, context, reopensAgent || asked.secretIntent);
}

function moveChat(route, parts, standing, asked) {
  stoodAgent = route.agent || null;
  stoodAt = hashFromRoute(route);
  if (asked.pageChanged && !asked.secretIntent && retargetChat(parts, standing)) return;
  placeChat(parts, standing);
}

/** Put the rail on a standing it is not on, over the selection that standing's
 *  page reads when the page is the one on screen. */
function placeChat(parts, standing, { projectOrigin = null, preservePageRoute = false } = {}) {
  const showGrantsImmediately = keepSecretsVisible(parts);
  disposeChat();
  if (!standing.key) return;
  chat = {
    ...standing, rail: null, chosen: false, projectOrigin, preservePageRoute,
    selection: !preservePageRoute && standsOn(page, standing) ? page.selection : createAgentSelection(),
  };
  standRail(parts, standing.context, showGrantsImmediately);
}

function disposeChat() {
  generation += 1;
  dropChatLock();
  waitingHead($("#agent-rail"))?.remove();
  chat?.rail?.dispose?.();
  chat = null;
}

/** Restore a chat history entry while keeping the neighboring page mounted. */
export function standChatSubview(route) {
  const parts = shellPartsForRoute(route);
  const standing = shellStanding(route, parts);
  if (agentAsked || !chatStandsOn(standing)) return standShell(route);
  if (!chat.rail?.setAgentView?.(parts.rail)) standRail(parts, standing.context);
  recordChatRoute(route);
  showAwaitedChat(route);
  return shellSelection();
}

/** The chat the reader chose from a menu, until its page stands. */
let awaitedChat = null; // { hash, onShown }

/**
 * The next stand on `route` shows the conversation it names, or its page's
 * usual one, then calls `onShown()` if there is one, even where that conversation is already up and the panel was
 * put away. Opening it before its page stands would not last: a page that
 * moves under a single panel puts the panel away. Ask only once the navigation
 * is committed. One-shot: a stand on any other route drops it.
 */
export function showChatWhenStood(route, onShown) {
  awaitedChat = { hash: hashFromRoute(route), onShown };
}

let keptPanelAt = null;

/** The next stand on `route` leaves a floating panel open over its page: the
 *  page was asked for from beside the chat, to go with it. One-shot, and asked
 *  only once the navigation is committed, as `showChatWhenStood` is. */
export function keepPanelOverPage(route) {
  keptPanelAt = hashFromRoute(route);
}

function takeKeptPanel(route) {
  const kept = keptPanelAt === hashFromRoute(route);
  keptPanelAt = null;
  return kept;
}

function takeAwaitedChat(route) {
  const awaited = awaitedChat?.hash === hashFromRoute(route) ? awaitedChat : null;
  awaitedChat = null;
  return awaited;
}

function showAwaitedChat(route) {
  const awaited = takeAwaitedChat(route);
  if (!awaited) return;
  chat.chosen = true;
  setFocusedSide(CHAT_SIDE);
  revealFace("detail");
  chatChanged();
  awaited.onShown?.();
}

export function recordChatRoute(route) {
  stoodAgent = route.agent || null;
  stoodAt = hashFromRoute(route);
}

function reconcileStandingRail(parts, context, reopen) {
  // An explicit link can name another agent on the same host. Other
  // navigations dismiss a grant view with the rest of the chat panel.
  const linked = parts.rail.agentView || parts.rail.addingAgent;
  if (reopen || (linked && !chat.rail?.setAgentView?.(parts.rail))) standRail(parts, context);
  else if (!linked) chat.rail?.setAgentView?.();
}

function keepChatSubview(route, rail) {
  if (!stoodAt || !chat.rail) return false;
  const previous = routeFromHash(stoodAt);
  if (!(route.agentView || previous.agentView) || !sameChatHost(previous, route)) return false;
  return chat.rail.setAgentView?.(rail);
}

/** Over a standing that is already up. */
function reopenAgentOnStand(route, fromNotification) {
  // An unqualified settings URL inside this project keeps its conversation.
  // Back to the linked agent then has no reason to rebuild the composer.
  if (isProjectSettings(route) && !hasChatPlace(route) && !fromNotification) return false;
  return linkReopensAgent(route, fromNotification);
}

function shellStanding(route, parts) {
  const context = parts ? surfaceContext(route) : null;
  return { context, key: parts && context ? parts.key : null };
}

/** A project's pinned conversation rides along to the next page of its project
 *  instead of being rebuilt, and that page then reads the selection it kept. */
function retargetChat(parts, { context, key }) {
  if (!key || !chat || chat.context !== context) return false;
  const kept = chat.rail?.retarget?.({ agentView: null, ...parts.rail, call: context.rpc,
    cacheScope: context.cacheScope, chatRepository: context.chatRepository,
    secretMetadataCache: context.secretMetadataCache });
  if (!kept) return false;
  ++generation;
  chat.key = key;
  page.selection = chat.selection;
  return true;
}

function keepSecretsVisible(parts) {
  return parts?.rail.agentView === "secrets" && chatIsShown()
    && Boolean($("#agent-rail")?.querySelector(".chat-secret-grants"));
}

/** The rail over this standing, replacing whatever rail is up. */
function standRail(parts, context, showGrantsImmediately = keepSecretsVisible(parts)) {
  const mine = ++generation;
  dropChatLock();
  chat.rail?.dispose?.();
  chat.rail = null;
  if (showGrantsImmediately) parts = { ...parts, rail: { ...parts.rail, showGrantsImmediately } };
  if (!parts.mintsProjectConversation) {
    chat.rail = mountRail(parts.rail, context);
    return;
  }
  standWaitingHead();
  chat.projectRailReady = standProjectRail(parts, context, mine);
}

/** A project's rail goes up only once its owner is found. Until then the pane
 *  wears a head with the way back, so a single panel is never a dead end. */
function standWaitingHead() {
  const host = $("#agent-rail");
  if (host) host.innerHTML = waitingHeadHtml();
}

/**
 * Open a conversation in the host, wherever the page is.
 *
 * The page does not move: its console, its body and its selection stay. The
 * URL names the conversation only while it is the page's own. Projects rows
 * and task author links keep their chat local to the panel.
 */
export function openChatRoute(route, { projectOrigin = null, preservePageRoute = Boolean(projectOrigin) } = {}) {
  watchLayout();
  const parts = shellPartsForRoute(route);
  const standing = shellStanding(route, parts);
  if (!standing.key) return false;
  if (chatStandsOn(standing) && chat.preservePageRoute === preservePageRoute) {
    showStandingChat(route, parts, standing.context);
  } else {
    placeChat(parts, standing, { projectOrigin, preservePageRoute });
  }
  chat.chosen = true;
  chat.projectOrigin = projectOrigin;
  if (!preservePageRoute) writeChatPlace(route);
  pageStayed();
  recordChatRoute(route);
  setFocusedSide(CHAT_SIDE);
  revealFace("detail");
  chatChanged();
  return true;
}

const namesOpenAgent = (route) => Boolean(route.agent) && !route.agentView && !route.newAgent
  && route.agent === (chat.selection.get() || stoodAgent);

function showStandingChat(route, parts, context) {
  // The new agent form keeps the last agent selected, so the rail has the say.
  if (namesOpenAgent(route) && chat.rail?.setAgentView?.(parts.rail) !== false) return;
  reconcileStandingRail(parts, context, Boolean(route.agent));
}

function writeChatPlace(route) {
  if (chatIsOnPage()) replaceChatSelection(chatPlaceOf(route));
  else if (hasChatPlace(App.route)) replaceChatSelection({});
}

/** The reader turned to something that is not this conversation (a task's
 *  discussion): it is no longer the chosen one, and follows the page again. */
export function releaseChat({ preserveRoute = false } = {}) {
  if (!chat?.chosen) return;
  chat.chosen = false;
  if (!preserveRoute && chatBindsRoute() && hasChatPlace(App.route)) replaceChatSelection({});
  chatChanged();
}

// A notification click asked for the conversation its link names, even where
// the URL already names it (core/app.js `followNotificationLink`, and a cold
// start on a notification's link, core/app.js `readRoute`).
let agentAsked = false;

/** The next stand is a notification open: it opens the conversation its route
 *  names, even over the same standing and the same agent, at its latest
 *  message. One-shot, taken by the stand it causes. */
export function askToOpenLinkedAgent() {
  agentAsked = true;
}

/** Whether this stand is the one a notification asked for, clearing the ask. */
function takeNotificationOpen() {
  const asked = agentAsked;
  agentAsked = false;
  return asked;
}

/** Whether this stand must put the rail on the agent its route names over a
 *  standing that is already up: a notification asked, or the link names
 *  another agent than the last stand did. Read before the stand moves on. */
function linkReopensAgent(route, asked) {
  const previous = stoodAgent;
  stoodAgent = route.agent || null;
  if (!route.agent) return false;
  return asked || (stoodAt !== null && route.agent !== previous);
}

const PROJECTS_RECORD_KIND = "projects";

/** Where this device keeps its project list, or null for a context with no
 *  cache scope (a test standing a page up without one). */
const projectsAddress = (context) => context.cacheScope?.address({ entityId: "", kind: PROJECTS_RECORD_KIND }) || null;

/** The project as this machine's cached list has it, or null while the list is
 *  cold. Both facts the rail wants come off the one row: the conversation's
 *  owner, and the name whose initial the project's bubbles wear. */
async function cachedProject(context, projectId) {
  const address = projectsAddress(context);
  const listed = address ? (await readCached(address))?.value : null;
  return (listed || []).find((project) => project.project_id === projectId) || null;
}

/** The owner the cached row names: null while the list is cold, or while the
 *  project has no conversation yet. */
const ownerOf = (row) => (row && (row.entity_id || row.run_id)) || null;

/**
 * Stand the project's rail up on the owner of its conversation.
 *
 * The owner is read from the CACHE first: the machine's project list (the sync
 * layer keeps it on disk) names it for every project that has one, so opening a
 * page asks the bridge nothing and the rail is up whether or not the connection
 * is. Only a project with no owner listed asks, through
 * `project.ensure_conversation` — the project's half of what
 * `workspace.ensure_conversation` is for a workspace: it answers the owner the
 * project already has, or mints one over a scratch directory Build owns.
 *
 * Nothing here names a harness, model or effort. What a project agent starts on
 * is the DEVICE's setting, held by the bridge beside its default harness, so a
 * new browser is never asked for something the machine that runs the agent
 * already holds.
 */
async function standProjectRail(parts, context, mine) {
  const row = await cachedProject(context, parts.rail.projectId);
  if (generation !== mine) return; // the reader left while the owner was found
  // The name rides along whether or not the row names an owner: a project the
  // bridge is about to mint a conversation for is still a project with a name,
  // and its bubbles should wear its initial the moment they appear.
  const named = { ...parts, rail: { ...parts.rail, projectName: row?.name || "" } };
  if (ownerOf(row)) chat.rail = mountRail({ ...named.rail, entityId: ownerOf(row) }, context);
  else chat.rail = standWhenAsked(named, context, mine);
}

/** The rail over a project whose list names no owner: whichever comes first,
 *  the list naming one or the machine answering to mint one. A question that
 *  can only be refused is not asked, and not toasted. Exactly one of the two
 *  mounts: the list's pending read is fenced the moment the machine is asked. */
function standWhenAsked(parts, context, mine) {
  const listed = standWhenListed(parts, context, mine);
  let waiting = true;
  let stopListening = () => {};
  const stop = () => {
    waiting = false;
    stopListening();
  };
  // Asked on the verdict of the greeting it goes out on, in the same turn: a
  // session adopted under the wait has a greeting of its own to wait for.
  const ask = async () => {
    if (!waiting || !canAnswer(context)) return;
    await whenGreeted(context, () => {
      if (!waiting) return null;
      stop();
      if (listed?.mounted() || generation !== mine) return null;
      listed?.dispose();
      return standOnAnswer(parts, context, mine);
    });
  };
  stopListening = onDeviceStateChanged(() => void ask());
  void ask();
  return {
    dispose() {
      stop();
      listed?.dispose();
    },
  };
}

/** The bridge's answer for a project the list names no owner for. A call that
 *  fails (a session dropped on a phone, mostly) leaves the page waiting on the
 *  list instead, and says so. */
async function standOnAnswer(parts, context, mine) {
  try {
    const answer = await context.rpc("project.ensure_conversation", { project_id: parts.rail.projectId });
    if (generation !== mine) return;
    chat.rail = mountRail({ ...parts.rail, entityId: answer?.entity_id || answer?.run_id || null }, context);
  } catch (error) {
    if (generation !== mine) return;
    notifyError("No conversation for this project", error.message || String(error));
    chat.rail = standWhenListed(parts, context, mine);
  }
}

/** The rail, once the sync layer lists an owner for the project. Until then a
 *  handle that only knows how to stop waiting. */
function standWhenListed(parts, context, mine) {
  const address = projectsAddress(context);
  if (!address) return null;
  let rail = null;
  let unsubscribe = null;
  let disposed = false;
  const tryMount = async () => {
    const row = await cachedProject(context, parts.rail.projectId);
    const owner = ownerOf(row);
    // A read that was in flight when the wait was given up mounts nothing: the
    // wait's owner has handed the rail to someone else.
    if (!owner || rail || disposed || generation !== mine) return;
    unsubscribe?.();
    unsubscribe = null;
    rail = mountRail({ ...parts.rail, projectName: row.name || "", entityId: owner }, context);
  };
  unsubscribe = subscribeCache(address, () => void tryMount());
  return {
    mounted: () => Boolean(rail),
    dispose() {
      disposed = true;
      unsubscribe?.();
      unsubscribe = null;
      rail?.dispose?.();
    },
  };
}

/** The conversation refuses changes while its OWN project is archived: the
 *  page beside it may be another project's, so no page holds this lock. One
 *  at a time, as there is one conversation. */
let chatLock = null;

function dropChatLock() {
  chatLock?.dispose();
  chatLock = null;
}

function mountRail(descriptor, context) {
  const host = $("#agent-rail");
  dropChatLock();
  waitingHead(host)?.remove();
  chatLock = mountArchivedProjectLock(host, { deviceId: context.deviceId, projectId: descriptor.projectId });
  return mountAgentRail(host, {
    ...descriptor,
    // The device's caller, not the session's: the machine can drop and resume
    // under a mounted shell, and the rail goes on asking the machine rather
    // than the socket it was built over.
    call: context.rpc,
    cacheScope: context.cacheScope,
    chatRepository: context.chatRepository,
    secretMetadataCache: context.secretMetadataCache,
    secretManagementCache: context.secretManagementCache,
    onSecretEdit: secretInventoryEditor(context),
    selection: chat.selection,
    // The one conversation host (#1661): no strip, no pin, and the URL is the
    // rail's to write only while the page stands where the conversation does.
    hosted: true,
    hostShown: chatIsShown,
    routeBound: chatBindsRoute,
    navigateChat: openChatRoute,
    ...CHAT_PLACE,
    headerLayout: () => (layoutState().effective === "two" ? "two-column" : "single"),
    standingPlace: pagePlace,
    // One-shot, set right before navigating to a branch just cut from the
    // toolbar's create form. Read here because the rail is mounted here now,
    // and cleared in the same breath so the next mount does not steal focus.
    autofocusComposer: takeComposerFocus() || Boolean(descriptor.secretEnvironmentIntent),
    ...adoptingSupplier(descriptor),
  });
}

const chatRoute = () => routeFromHash(stoodAt);

/** The conversation stays where it is and names something else: another agent
 *  or a new one. Only the page's own conversation is in the URL. */
function replaceChatPlace(place) {
  if (chatBindsRoute()) replaceChatSelection(place);
  else recordChatRoute({ ...chatRoute(), ...chatPlaceOf(place) });
  chatChanged();
}

/** Turn the conversation to a view of an agent (its grants) or back from one.
 *  Over another page that is no history entry: the URL is not this one's. */
function setChatView(agent, agentView) {
  if (chatBindsRoute()) return setChatAgentView(agent, agentView);
  const route = { ...chatRoute(), agent, agentView, newAgent: undefined };
  const parts = shellPartsForRoute(route);
  if (!chat.rail?.setAgentView?.(parts.rail)) standRail(parts, chat.context);
  recordChatRoute(route);
  return chatChanged();
}

/** Where the hosted rail stands and how it moves (core/agentRail.js `hostSeamOf`). */
const CHAT_PLACE = {
  place: () => (chatBindsRoute() ? App.route : chatRoute()),
  replacePlace: replaceChatPlace,
  setAgentView: setChatView,
};

/** Whether this mount is the one that was asked to open with the composer
 *  focused — true at most once per navigation. */
function takeComposerFocus() {
  const wanted = App.focusComposerOnMount === true;
  App.focusComposerOnMount = false;
  return wanted;
}

/**
 * The one fact the shell cannot know: who is claiming the checkout under a
 * branch.
 *
 * Two surfaces on a branch page can mutate an unclaimed checkout first — the
 * rail's first message and the review's first comment — and near-simultaneous
 * adoptions would ask for two owners of one checkout. The page holds the single
 * adopter both take theirs from (core/adoption.js `createAdopters`), so it hands
 * it over here rather than the shell building a second one.
 *
 * Only a branch gets the indirection: `context.adopting` is a truthy test in the
 * rail, and a supplier installed on a kind whose page never fills it would
 * suppress the rail's own fallback adopter (core/agentRail.js `adoptingCall`).
 */
function adoptingSupplier(descriptor) {
  if (descriptor.kind !== "branch") return {};
  return { adopting: () => (chatIsOnPage() && page.late.adopting?.()) || null };
}

/** The device and project the page stands on, and the workspace where the page
 *  is one's, for what a conversation may be told about what the reader is
 *  looking at (core/contextShare.js). */
function pagePlace() {
  const { deviceId = null, projectId = null, workspaceId = null } = App.route || {};
  return projectId ? { deviceId, projectId, workspaceId } : null;
}

/**
 * Put the panel away when it is covering the page, and say whether it was.
 *
 * Floating, the inbox panel is laid OVER the page, so a press that changes the
 * page changes something the reader cannot see: they tap Tasks, or a task line
 * inside the conversation, and the same chat is still there (#62). Docked
 * beside the page the panel costs the page nothing and stays.
 *
 * Nothing is unmounted: the same conversation is one press away, where it was.
 */
export function collapseChatOverPage() {
  if (!layoutFloats()) return false;
  setPanelOpen(false);
  return true;
}

// The place the page last stood, as the URL names it. Two routes that write
// one hash are one place, which is the question being asked: did the reader go
// somewhere, or is this the same page painting again?
let pageAt = null;
// The route the conversation last stood on, and the agent it named.
let stoodAt = null;
let stoodAgent = null;

/**
 * Whether this stand is a NAVIGATION, whatever made it.
 *
 * The panel gets out of the way of one, and that is enforced at the one place
 * every route change passes through rather than on each link, because the
 * links are not a list anybody can keep: a notice line, an action line, a task
 * card, a surfaces pill, whatever the markdown renderer produced (#56).
 *
 * Not the first stand — there is nothing open to put away.
 */
function pageMoved(route) {
  const here = hashFromRoute(route);
  const moved = pageAt !== null && pageAt !== here;
  pageAt = here;
  return moved;
}

/** A chat opened over the page may have written its name into the address. The
 *  page has not moved, so its next redraw must not put the chat away. */
function pageStayed() {
  if (pageAt !== null) pageAt = hashFromRoute(App.route);
}

/** A fact only the standing page knows, handed to the shell part that needs it.
 *  Read lazily by the rail, so this may land after the mount — which it does:
 *  the page paints after the shell stands. */
export function refineShell(facts) {
  if (page) Object.assign(page.late, facts);
}

/**
 * Take the page's parts down and leave its regions empty.
 *
 * For the page that knows the route is standing on something that is not there
 * — a branch whose folder is not a repository yet has no conversation and no
 * checkout to open terminals in. A conversation the reader chose from somewhere
 * else is not the page's to take down.
 */
export function dropShell() {
  if (!chat?.chosen || chatBindsRoute()) disposeChat();
  page?.console?.dispose?.();
  page = { key: null, context: null, selection: createAgentSelection(), late: {}, console: null };
  chatChanged();
}

/** Teardown for tests and for a gate that tears the session down. */
export function stopShell() {
  pageAt = null;
  stoodAt = null;
  stoodAgent = null;
  agentAsked = false;
  disposeChat();
  page?.console?.dispose?.();
  page = null;
  stopLayoutWatch?.();
  stopLayoutWatch = null;
}
