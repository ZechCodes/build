// App shell: shared state, the hash router wiring, and render dispatch.

import { $ } from "./dom.js";
import {
  carryChatPlace, chatPlaceOf, hashFromRoute, namesRetiredOverview, routeFromHash, routeHashAlreadyStands, sameChatHost,
  takePushOpenMark, withDeviceOrResolve,
} from "./core/router.js";
import { renderInbox } from "./views/inbox.js";
import { renderBranch } from "./views/branchView.js";
import { renderWorkspace } from "./views/workspaceView.js";
import { renderProject } from "./views/projectView.js";
import { renderTask } from "./views/taskView.js";
import { renderTrackerTask } from "./views/trackerTaskView.js";
import { renderAppSettings } from "./views/appSettingsPage.js";
import { renderDeviceSettingsPage } from "./views/deviceSettingsPage.js";
import { hideDeviceDialog, showDeviceDialog } from "./views/deviceDashboard/dialog.js";
import { renderCaptureDecision } from "./views/captureDecision.js";
import { renderResolving } from "./views/resolving.js";
import { markConsoleTerminal } from "./core/consoleModel.js";
import { inboxRouteChanged } from "./core/inboxShell.js";
import { toolbarRouteChanged } from "./core/toolbar.js";
import { askToOpenLinkedAgent, chosenChat, openChatRoute, recordChatRoute, showChatWhenStood, standChatSubview, standShell, stopShell } from "./core/shell.js";
import { clearCacheScope } from "./core/cacheScope.js";
import { wipeSpaces } from "./core/spaces.js";
import { wipeCache } from "./core/localCache.js";
import { resetTaskWaitingOnHistory } from "./core/taskWaitingOnSupport.js";
import { wipeUiRecords } from "./core/localUiStore.js";
import { resetUiWriters } from "./core/localUiState.js";
import { resetNavigationVisits } from "./core/navigationVisits.js";
import { routeChanged } from "./core/cacheSync.js";
import { canAnswer, contextFor, deviceContextIdentity, onDeviceStateChanged, resetDeviceContexts } from "./core/deviceContexts.js";
import { notifyNavigationCommitted } from "./core/navigationLifetime.js";
import { appSettingsCategory, isAppSettings, isAppSettingsIndex } from "./core/appSettingsRoute.js";
import {
  deviceProjectsRoute, deviceSettingsCategory, isDeviceProjectList, isDeviceSettings, isDeviceSettingsIndex, openDeviceProject, sameDeviceSettings,
} from "./core/deviceSettingsRoute.js";
import { isDeviceDashboard } from "./core/deviceDashboardRoute.js";
import {
  arriveAtEntry, focusPageUnder, forgetDeviceDialog, isOnDeviceDialog, leaveDeviceDialog, pageHash, pushDeviceDialog, replacePage,
} from "./core/deviceDialogHistory.js";
import { isProjectSettings, projectSettingsLinkId } from "./core/projectSettingsRoute.js";
import { elementById, returnFocus } from "./core/returnFocus.js";
import { isSettingsEntry, keptSettingsState, restoreSettingsTrigger, settingsReturn, writeSettingsHistory } from "./core/settingsHistory.js";
import { deviceKey, routeProjectKey, splitDeviceKey } from "./core/deviceKey.js";
import {
  focusSettingsHeading, focusSettingsSection, restoreProjectSettingsTrigger,
  leaveProjectSettings, projectSettingsOrigin, rememberProjectSettingsRail,
  restoreProjectSettingsRail, sameProjectSettings, stateForSettingsSubview, writeProjectSettingsHistory,
} from "./core/projectSettingsHistory.js";
import { projectKeyVisible, projectSpace, projectsListed, subscribeSpaceView, workspaceProject } from "./core/spaceView.js";
import { openSpace, readSpaces, supportsSpaces } from "./core/spaces.js";
import { clearConversation, selectedTask } from "./core/conversationHost.js";
import { closeSpaceModals } from "./core/modal.js";
import { closeCompose } from "./core/composeView.js";
import { notifyEach } from "./core/notifyEach.js";
import { resetSpaceInbox } from "./core/inboxView.js";
import { App, SELECTED_DEVICE_KEY } from "./appState.js";
export { App } from "./appState.js";
import { forgetHomeFollow, forgetRendezvousSockets, forgetSecurityStops } from "./connection.js";
import { followTerminalDevice, resetTerminalManager, terminalDeviceId } from "./terminal/manager.js";
import { mountFocusMemory } from "./core/focusMemory.js";
import { resetDeviceFilterCache } from "./core/deviceFilter.js";
import { resetFileUploads } from "./core/fileUploads.js";
import { resetPendingPairing } from "./core/pendingPairing.js";
import { trackBridgeUpdateDevices } from "./core/bridgeUpdates.js";
import { resetWriteOperationRuntime } from "./core/writeOperationRuntime.js";
import { wipePendingOperations } from "./core/writeOperationCache.js";
import { resetHttpConnections } from "./core/httpConnections.js";
import { resetVoiceRuntime } from "./core/voiceAgent/runtime.js";

// Which machines the rail lists (core/deviceFilter.js). Minted here, beside the
// pick, because this is where both are read off the browser at boot.
export const DEVICE_FILTER_KEY = "build.deviceFilter";

/**
 * Put the application back to its just-loaded state: no route guard, no route
 * attempt in flight, nobody being read, no device open, no terminals on any
 * machine, no cache addressed and nothing left on disk from the account that
 * was here.
 *
 * The current product signs out by leaving this document, so nothing in the
 * running app calls this — it is what an embedder or future in-place auth
 * would call before replacing the account, and what a suite calls between
 * cases so one test's devices cannot answer the next one's reads.
 *
 * THIS IS THE ONLY CALLER OF `wipeCache` (and `wipeUiRecords`), and there is deliberately no second
 * one for signing out. Signing out navigates away from this document: the tab
 * that would have to do the wiping is gone before it could, and the next
 * account arrives in a new document that calls this on its way in. A wipe
 * wired to a sign-out button would be a promise the product cannot keep —
 * a closed tab makes none of its calls — so the guarantee is made where it can
 * be: nothing of the previous account survives the reset that precedes the
 * next one.
 */
export function resetApplication() {
  App.accountEpoch += 1;
  resetVoiceRuntime();
  App.deviceTransportPolicy = null;
  App.devices = [];
  resetHttpConnections();
  void resetWriteOperationRuntime().then(() => wipePendingOperations()).catch(() => {});
  resetUiWriters();
  resetNavigationVisits();
  if (isProjectSettings(mountedRoute) || isSettingsEntry(mountedRoute)) unmountView();
  trackBridgeUpdateDevices([]);
  deletedProjects.clear();
  mountedRoute = null;
  hideDeviceDialog();
  forgetDeviceDialog();
  routeAttempt += 1;
  pendingLeaveDecision = null;
  App.routeLeaveGuard = null;
  App.viewingContext?.setEnabled?.(false);
  // Invalidate attempt authority before retiring contexts: a late greeting or
  // mint belongs to the old account and cannot land while teardown runs.
  resetFileUploads();
  resetTerminalManager();
  forgetRendezvousSockets();
  resetDeviceContexts();
  resetTaskWaitingOnHistory();
  // The terminals are on nobody now, so the next route that names a device is a
  // move however familiar the name, and home has been followed for nobody.
  terminalRouteDeviceId = null;
  forgetHomeFollow();
  forgetSecurityStops();
  resetDeviceFilterCache();
  App.deviceFilter = null;
  // A device the last account approved is nothing this one waits for.
  resetPendingPairing();
  clearCacheScope();
  // The cache is what the app paints from, so the previous account's board,
  // conversations and diffs go with its devices. Not awaited: the reset is
  // synchronous, and every address it could be read through is already dead.
  // Its unsent drafts and UI state are in their own store, and go too.
  wipeSpaces();
  void wipeCache();
  void wipeUiRecords();
}

export function rememberSelectedDevice(deviceId) {
  App.selectedDeviceId = deviceId;
  if (deviceId) localStorage.setItem(SELECTED_DEVICE_KEY, deviceId);
  else localStorage.removeItem(SELECTED_DEVICE_KEY);
}

let acceptedHash = null;
let routeAttempt = 0;
let pendingLeaveDecision = null;

function mayLeaveRoute() {
  const guard = App.routeLeaveGuard;
  if (!guard) return Promise.resolve(true);
  if (!pendingLeaveDecision || pendingLeaveDecision.guard !== guard) {
    const pending = { guard, decision: null };
    pending.decision = Promise.resolve(guard())
      .catch(() => false)
      .finally(() => {
        if (pendingLeaveDecision === pending) pendingLeaveDecision = null;
      });
    pendingLeaveDecision = pending;
  }
  return pendingLeaveDecision.decision;
}

/**
 * Take up a route: hold it, and answer with the link that names it.
 *
 * The route as given is what the URL says; the route the app stands on is that
 * route once it names a machine, or the resolve hop that finds one. A parked
 * route has no hash of its own, so the link is written from the route as given.
 */
function standOn(route) {
  // What the reader is looking at belongs to the PAGE (#21 has the task page
  // name its task, so the project agent beside it knows which one is open), so
  // it is dropped when the page is replaced and not merely when the URL moves.
  if (pageIsChanging(route)) App.viewingContext.clear();
  App.route = withDeviceOrResolve(route);
  // Every route the app takes up comes through here — a navigation and a move
  // within a surface alike — and either can change which workspace is on
  // screen. The sync layer's realtime subscription follows it (core/cacheSync).
  routeChanged();
  return hashFromRoute(route);
}

function applyRoute(route, { trigger, replaceEntry, ...entry } = {}) {
  route = survivingRoute(route);
  App.routeLeaveGuard = null;
  notifyNavigationCommitted();
  // Settings opened from the Device dialog are not a move within the page under it.
  const previous = isOnDeviceDialog() ? routeFromHash(location.hash) : App.route;
  if (!entry.automaticReviewOpening) forgetDeviceDialog();
  const hash = standOn(route);
  if (isProjectSettings(route)) {
    acceptProjectSettings(previous, route, hash, trigger);
    return;
  }
  rememberProjectSettingsRail(route);
  if (isSettingsEntry(route)) {
    writeSettingsHistory(previous, route, hash, { trigger, replaceEntry });
    renderSettingsEntry();
    return;
  }
  acceptWorkRoute(hash, entry);
}

function acceptWorkRoute(hash, { newEntry = false, automaticReviewOpening = false }) {
  // Promotion from a workspace task to its default review keeps the current
  // entry a plain visit. A copied URL carries only the saved review target.
  if (automaticReviewOpening) {
    replacePage({ taskReviewOpening: hash }, hash);
    acceptedHash = null;
    render();
    return;
  }
  if (location.hash !== hash) {
    // Ordinary app moves keep their replacement contract. Picking a search result
    // explicitly adds one entry so Back restores the work it switched away from.
    acceptedHash = hash;
    if (newEntry) location.hash = hash;
    else location.replace(hash); // hashchange re-enters render after this view settles
  } else {
    if (history.state?.taskReviewOpening === hash) history.replaceState(null, "", hash);
    acceptedHash = null;
    render();
  }
}

function acceptProjectSettings(previous, route, hash, trigger) {
  writeProjectSettingsHistory(previous, route, hash, { trigger });
  if (sameProjectSettings(previous, route)) rememberProjectSettingsRail(route, { fromHistory: true });
  rememberChatHistory(route);
  renderSettingsEntry();
}

/** A pushed entry fires no hashchange, so the page it names is rendered here,
 *  once the view that navigated has settled. */
function renderSettingsEntry() {
  acceptedHash = null;
  const standing = App.route;
  queueMicrotask(() => {
    if (!mayRender() || App.route !== standing) return;
    render();
    focusSettingsHeading();
  });
}

/** Selection checks run synchronously at the commit boundary, after any leave
 * decision and attempt arbitration, before the route or history can change. */
function commitRoute(route, options) {
  if (options?.beforeCommit?.() === false) return false;
  applyRoute(route, options);
  return true;
}

/** Draw the Device dialog the address bar names, or put it away. It stands only
 *  over a page: a gate screen that takes #root takes it down too. */
function settleDeviceDialog() {
  const key = dashboardProjectKey();
  if (mountedRoute && key && !projectKeyVisible(key)) return render();
  if (mountedRoute && isOnDeviceDialog()) showDeviceDialog(closeDeviceDialog);
  else hideDeviceDialog();
}

function closeDeviceDialog() {
  if (isOnDeviceDialog() && leaveDeviceDialog()) uncoverPage();
}

/** The page under the dialog was never left, so only focus goes back to it. */
function uncoverPage(left) {
  notifyNavigationCommitted(); // sheets opened from the dialog go with it
  settleDeviceDialog();
  rememberChatHistory(App.route);
  focusPageUnder(left);
}

/** The moves that leave the page alone: opening the Device dialog over it, and
 *  following a link in the dialog to that same page. Undefined for the rest. */
function moveOverPage(route, { trigger, beforeCommit, automaticReviewOpening, authorize } = {}, attempt) {
  const opens = isDeviceDashboard(route);
  const returns = isOnDeviceDialog() && !automaticReviewOpening && hashFromRoute(route) === pageHash();
  if (!opens && !returns) return undefined;
  const commit = () => {
    if (attempt !== routeAttempt || beforeCommit?.() === false) return false;
    if (returns) closeDeviceDialog();
    else {
      pushDeviceDialog(hashFromRoute(route), trigger);
      queueMicrotask(settleDeviceDialog); // once the view that navigated has settled
    }
    return true;
  };
  return authorize ? authorize(commit) : commit();
}

export function go(route, options) {
  const attempt = ++routeAttempt;
  const moved = moveOverPage(route, options, attempt);
  if (moved !== undefined) return moved;
  if (chatSubviewTransition(App.route, route)) {
    if (options?.beforeCommit?.() === false) return false;
    setChatAgentView(route.agent, route.agentView);
    return true;
  }
  const guard = App.routeLeaveGuard;
  if (options?.authorize) {
    const commit = () => attempt === routeAttempt && commitRoute(route, options);
    const authorized = () => options.authorize(commit);
    return guard ? mayLeaveRoute().then((allowed) => allowed && authorized()) : authorized();
  }
  if (!guard) return commitRoute(route, options);
  return mayLeaveRoute().then((allowed) => {
    const current = allowed && attempt === routeAttempt;
    return current && commitRoute(route, options);
  });
}

function chatSubviewTransition(previous, next) {
  const { agentView: from } = previous;
  const { agentView: to } = next;
  const togglesGrants = (from || to) === "secrets" && !(from && to);
  return togglesGrants && previous.agent && previous.agent === next.agent
    && Boolean(previous.newAgent) === Boolean(next.newAgent) && sameChatHost(previous, next);
}

let chatHistoryEntry = null;

function rememberChatHistory(route) {
  const origin = history.state?.chatSecretGrants;
  chatHistoryEntry = origin ? { hash: hashFromRoute(route), origin } : null;
}

function returnsWithinChatHistory(previous, next) {
  if (!sameChatHost(previous, next)) return false;
  const from = hashFromRoute(previous);
  const to = hashFromRoute(next);
  // The entry created for grants still owns its Back/Forward pair after a
  // bubble press replaces it with another chat on the same page.
  const back = chatHistoryEntry?.hash === from && chatHistoryEntry.origin === to;
  return back || history.state?.chatSecretGrants === from;
}

function isChatHistoryChange(previous, next) {
  return chatSubviewTransition(previous, next) || returnsWithinChatHistory(previous, next);
}

function updateChatPlace(place) {
  // The page still owns its standing and may be holding a write guard. Keep
  // its route objects live and change only the query fields the rail owns.
  if (mountedRoute && sameChatHost(App.route, mountedRoute)) Object.assign(mountedRoute, place);
  Object.assign(App.route, place);
  inboxRouteChanged();
}

function acceptChatSubview(place) {
  updateChatPlace(place);
  rememberChatHistory(App.route);
  rememberProjectSettingsRail(App.route);
  if (!App.gated) standChatSubview(App.route);
}

function replaceChatHistory(hash) {
  const { chatSecretGrants: _opening, ...state } = history.state || {};
  history.replaceState(state, "", hash);
}

export function setChatAgentView(agent, agentView) {
  routeAttempt += 1;
  const place = { agent, agentView, newAgent: undefined };
  const hash = hashFromRoute({ ...App.route, ...place });
  if (agentView && !routeHashAlreadyStands(location.hash, hash)) {
    const origin = hashFromRoute({ ...App.route, ...place, agentView: undefined });
    if (!routeHashAlreadyStands(location.hash, origin)) history.replaceState(history.state, "", origin);
    history.pushState({ ...stateForSettingsSubview(), chatSecretGrants: origin }, "", hash);
  } else if (!agentView) {
    if (history.state?.chatSecretGrants === hash) return history.back();
    replaceChatHistory(hash);
  }
  acceptChatSubview(place);
}

// Stamp a local rail selection into the current history entry so a later
// page navigation or tab write can restore the chat the reader chose.
export function replaceChatSelection(place) {
  routeAttempt += 1;
  updateChatPlace(chatPlaceOf(place));
  replacePage(history.state, hashFromRoute(App.route));
  rememberChatHistory(App.route);
  rememberProjectSettingsRail(App.route);
  recordChatRoute(App.route);
}

// A deleted project may still be named by a Back or Forward entry.
const deletedProjects = new Set();
const openProjectKey = route => {
  const opened = openDeviceProject(route);
  return opened ? deviceKey(route.id, opened.projectId) : routeProjectKey(route);
};
const withoutProject = route => isDeviceSettings(route) ? deviceProjectsRoute(route.id) : { name: "inbox" };
const survivingRoute = route => deletedProjects.has(openProjectKey(route)) ? withoutProject(route) : route;

/** `leave` is the way off the page of the project, for a page that is not the
 *  project's own. */
export function returnAfterProjectDeletion(route, leave) {
  deletedProjects.add(routeProjectKey(route));
  if (survivingRoute(App.route) === App.route) return;
  if (leave) return leave();
  const origin = routeFromHash(projectSettingsOrigin());
  if (survivingRoute(origin) === origin && leaveProjectSettings()) return;
  return go({ name: "inbox" });
}

/**
 * Record where the reader is standing, without re-rendering.
 *
 * A surface that moves WITHIN itself — the Files tab opening another file —
 * still owes the URL an answer, so the link stays sendable and a reload lands
 * in the same place. Going through `go` would tear the surface down and build
 * it again around the same tab, refetching everything it already holds and
 * losing the reader's place in it.
 */
export function markRoute(route, { automaticReviewOpening = false, preserveHash = false } = {}) {
  const hash = standOn(carryChatPlace(route, App.route));
  const taskReviewOpening = automaticReviewOpening ? hash : undefined;
  if (history.state?.taskReviewOpening === taskReviewOpening
    && (preserveHash ? routeHashAlreadyStands(pageHash(), hash) : pageHash() === hash)) return;
  replacePage(taskReviewOpening ? { taskReviewOpening } : keptSettingsState(route), hash);
  rememberChatHistory(App.route);
}

/** A settings page has one link; an older one to it is written again as that. */
const isSettingsPage = (route) => (isProjectSettings(route) || isDeviceSettings(route)) && Boolean(route.section);

/** The route of the page the URL names, or of the one under the Device dialog.
 *
 *  A pre-redesign `term-<n>` URL also names a terminal, and the canonical URL
 *  it rewrites to has nowhere to keep it — the console is not a tab any more.
 *  So it is handed to the console here, at the one place every URL is read,
 *  and the next console to mount opens on it. */
function readRoute() {
  const { hash, fromPush } = takePushOpenMark(pageHash());
  if (fromPush) {
    // A notification opened this link: its first stand lands on the latest
    // message, and the URL keeps no trace of it (no new history entry).
    askToOpenLinkedAgent();
    replacePage(null, hash);
  }
  const requested = routeFromHash(hash);
  const surviving = survivingRoute(requested);
  if (surviving !== requested) replacePage(null, hashFromRoute(surviving));
  const route = restoreProjectSettingsRail(App.route, surviving);
  const settings = route.name === "resolve" ? route.route : route;
  if (isSettingsPage(settings)) {
    const canonical = hashFromRoute(settings);
    if (canonical !== hash) replacePage(history.state, canonical);
  }
  if (namesRetiredOverview(hash)) openUsualChat(route);
  if (route.term) markConsoleTerminal(route.term);
  rememberChatHistory(route);
  rememberProjectSettingsRail(route, { fromHistory: true });
  return route;
}

/** An old link to the Agents overview (#448) shows its page's usual chat, and
 *  leaves the page's own address behind. */
function openUsualChat(route) {
  showChatWhenStood(route);
  replacePage(history.state, hashFromRoute(route));
}

/**
 * Route to a notification's deep link in this open window (push.js
 * `installPushOpenListener`), opening the conversation it names even where the
 * URL already names it and the rail was left collapsed or on another agent. A
 * link to the page already standing is stood again rather than waiting on a
 * hashchange that never comes. The stand this causes lands on the latest
 * message; the service worker's mark is dropped, so the URL never keeps it.
 */
export function followNotificationLink(markedHash) {
  const { hash } = takePushOpenMark(markedHash);
  askToOpenLinkedAgent();
  if (isOnDeviceDialog() && pageHash() === hash) closeDeviceDialog();
  else if (location.hash !== hash) {
    location.hash = hash;
    return;
  }
  if (!App.gated) standShell(App.route);
}

/** Take up the entry the browser has moved to, and answer with the Device
 *  dialog that move opened, turned or left. */
const arrive = (from) => arriveAtEntry(isDeviceDashboard(routeFromHash(location.hash)), from);

const hashIn = (url) => (url?.includes("#") ? url.slice(url.indexOf("#")) : "");

// Whether the router is following the address bar. A page can still be drawing
// when it stops, and by then the document may be gone.
let routerRuns = false;

// A direct link selects its owner's space. An already mounted project moving
// away is different: it must never pull a recording window along with it.
let followingLink = false;
let pendingSpaceRoute = null;

export function requestSpace(id) {
  if (readSpaces().openId === id) return;
  const attempt = ++routeAttempt;
  if (!App.routeLeaveGuard) return openSpace(id);
  return mayLeaveRoute().then(allowed => {
    if (allowed && routeAttempt === attempt) openSpace(id);
  });
}

function dashboardProjectKey() {
  if (!isOnDeviceDialog()) return null;
  const dashboard = routeFromHash(location.hash);
  return dashboard.project ? deviceKey(dashboard.id, dashboard.project) : null;
}

// A project activity dialog has its own address and keeps the page underneath.
// If the dialog crosses spaces, replace the page it will uncover with Inbox.
function linkProjectKey() {
  const dialog = dashboardProjectKey();
  const page = openProjectKey(App.route);
  if (dialog && page && (!projectKeyVisible(dialog) || !projectKeyVisible(page))) {
    replacePage(null, standOn({ name: "inbox" }));
  }
  return dialog || page;
}

function resumeSpaceRoute() {
  if (routerRuns && pendingSpaceRoute && pendingSpaceRoute === App.route) render();
}

function missingSpaceProject(deviceId) {
  if (!projectsListed(deviceId, resumeSpaceRoute)) {
    pendingSpaceRoute = App.route;
    return false;
  }
  // A real list, including an empty list, settles a missing link. Use the
  // same fallback as Back or Forward after a local deletion.
  forgetDeviceDialog();
  history.replaceState(null, "", standOn(withoutProject(App.route)));
  return true;
}

function followSpaceLink() {
  const key = linkProjectKey();
  pendingSpaceRoute = null;
  if (!key || App.route.name === "resolve") return true;
  const { deviceId, projectId } = splitDeviceKey(key);
  const owner = App.route.name === "workspace" && workspaceProject(deviceId, App.route.workspaceId);
  if (owner && owner !== projectId) {
    history.replaceState(null, "", standOn({ name: "inbox" }));
    return true;
  }
  const id = projectSpace(deviceId, projectId);
  if (!id && supportsSpaces(deviceId)) return missingSpaceProject(deviceId);
  const desired = id || "default";
  if (desired !== readSpaces().openId) {
    followingLink = true;
    try { openSpace(desired); }
    finally { followingLink = false; }
  }
  return true;
}

function clearSpaceOverlays() {
  closeSpaceModals();
  closeCompose();
  // The composer fades file details out in a body-level popover.
  document.querySelectorAll(".composer-popover").forEach(node => node.remove());
  $("#scrim")?.classList.remove("show");
  $("#sheet")?.replaceChildren();
}

function emptyShellRegions() {
  for (const id of ["root", "dir-rail", "agent-rail", "task-chat", "console-region"]) {
    document.getElementById(id)?.replaceChildren();
  }
}

// A step that throws is reported, and the rest still run: the page is drawn
// again after this, and nothing of the last space may stay behind it.
// The steps are read here, not at load, because this module sits in import cycles.
function clearSpaceContent() {
  notifyEach(new Set([
    notifyNavigationCommitted, unmountView, stopShell, clearConversation, clearSpaceOverlays, emptyShellRegions, resetSpaceInbox,
  ]));
}

function leavingSpacePage(switched) {
  if (App.route.name === "capture") return true;
  return [dashboardProjectKey(), openProjectKey(App.route)].some(key => key && (switched || !projectKeyVisible(key)));
}

// General stays mounted with its unsaved name. The chat beside it can
// belong to another project, in particular inside Device settings.
function keepMovedProject(key) {
  const agent = chosenChat();
  const task = selectedTask();
  const agentLeaves = agent && routeProjectKey(agent.route) !== key;
  if (agentLeaves) {
    stopShell();
    $("#agent-rail")?.replaceChildren();
  }
  if (agentLeaves || (task && task.projectKey !== key)) {
    clearConversation();
    $("#task-chat")?.replaceChildren();
  }
  if (agentLeaves) standShell(App.route);
  clearSpaceOverlays();
  resetSpaceInbox();
}

function spaceChanged({ switched, removed, movedProject }) {
  if (!switched && !removed) return resumeSpaceRoute();
  // The rail can already be painted while a deep link waits for its
  // project list or during cold boot, even though no page is mounted.
  if (followingLink) return clearSpaceContent();
  if (!mountedRoute && !pendingSpaceRoute) return;
  if (movedProject && movedProject === openProjectKey(App.route)) return keepMovedProject(movedProject);
  if (leavingSpacePage(switched)) {
    routeAttempt += 1;
    acceptedHash = null;
    forgetDeviceDialog();
    history.replaceState(null, "", standOn({ name: "inbox" }));
  }
  clearSpaceContent();
  if (mayRender()) render();
}

export function initRouter() {
  routerRuns = true;
  arrive();
  App.route = readRoute();
  const stopSpaceWatch = subscribeSpaceView(spaceChanged);
  const stopDeviceWatch = onDeviceStateChanged(restandOverLandedMachine);
  document.addEventListener("click", followRouteLink);
  window.addEventListener("hashchange", acceptHashChange);
  return () => {
    routerRuns = false;
    routeAttempt += 1;
    stopSpaceWatch();
    stopDeviceWatch();
    document.removeEventListener("click", followRouteLink);
    window.removeEventListener("hashchange", acceptHashChange);
  };
}

/** Whether the page this entry names is the one already drawn. */
function pageStands(next) {
  return Boolean(mountedRoute) && next.name === App.route.name && hashFromRoute(next) === hashFromRoute(App.route)
    && !takePushOpenMark(location.hash).fromPush;
}

function drawAcceptedRoute() {
  acceptedHash = null;
  App.route = readRoute();
  if (mayRender()) render();
}

/** Take up a move that leaves the drawn page standing: only the Device dialog
 *  over it opened, turned or closed, or only its chat changed. */
function arriveOverPage(from) {
  const drawn = acceptedHash === null;
  acceptedHash = null;
  const dialog = arrive(from);
  const next = survivingRoute(routeFromHash(pageHash()));
  if (dialog && drawn && pageStands(next)) {
    if (isOnDeviceDialog()) settleDeviceDialog();
    else uncoverPage(dialog);
    return true;
  }
  if (!isChatHistoryChange(App.route, next)) return false;
  acceptChatSubview(chatPlaceOf(readRoute()));
  settleDeviceDialog();
  return true;
}

async function acceptHashChange(event) {
  if (acceptedHash === location.hash) return drawAcceptedRoute();
  const attempt = ++routeAttempt;
  if (arriveOverPage(hashIn(event.oldURL))) return;
  const requestedHash = location.hash;
  const allowed = await mayLeaveRoute();
  if (attempt !== routeAttempt || location.hash !== requestedHash) return;
  if (!allowed) {
    history.replaceState(null, "", hashFromRoute(App.route));
    settleDeviceDialog();
    return;
  }
  notifyNavigationCommitted();
  const previous = App.route;
  App.route = readRoute();
  if (pageIsChanging(App.route)) App.viewingContext.clear();
  if (mayRender()) void renderHashChange(previous);
}

async function renderHashChange(previous) {
  const route = App.route;
  const [, returnTheFocus] = FOCUS_RETURNS.find(([left]) => left(previous)) || [];
  if (!returnTheFocus) return render();
  const hash = location.hash;
  await render();
  if (!routerRuns) return;
  if (location.hash === hash && !isOnDeviceDialog()) returnTheFocus(previous, route);
}

function returnFromProjectSettings(previous, route) {
  if (sameProjectSettings(previous, route)) {
    if (route.section) focusSettingsHeading();
    else focusSettingsSection(previous.section);
  }
  else if (!isProjectSettings(route)) restoreProjectSettingsTrigger();
}

// What the category index of either settings surface needs to know of itself.
const SETTINGS_SURFACES = [
  { stays: (a, b) => isAppSettings(a) && isAppSettings(b), isIndex: isAppSettingsIndex, category: appSettingsCategory },
  { stays: sameDeviceSettings, isIndex: isDeviceSettingsIndex, category: deviceSettingsCategory },
];

/** Back from a project to its device's list lands on that project's row. */
function returnToProjectRow(previous, route) {
  const left = sameDeviceSettings(previous, route) && isDeviceProjectList(route) && openDeviceProject(previous);
  if (!left) return false;
  returnFocus(() => elementById(projectSettingsLinkId(previous.id, left.projectId)));
  return true;
}

function returnFromSettings(previous, route) {
  if (returnToProjectRow(previous, route)) return;
  const surface = SETTINGS_SURFACES.find(({ stays }) => stays(previous, route));
  if (surface?.isIndex(route)) focusSettingsSection(surface.category(previous));
  else if (!surface && settingsReturn()) restoreSettingsTrigger();
  else if (isSettingsEntry(route)) focusSettingsHeading();
}

const FOCUS_RETURNS = [
  [isProjectSettings, returnFromProjectSettings],
  [isSettingsEntry, returnFromSettings],
];

function followRouteLink(event) {
  if (event.defaultPrevented || event.button !== 0) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = event.target.closest?.("a[href]");
  const hash = routeLinkHash(link);
  if (!hash) return;
  event.preventDefault();
  activateRouteLink(link, routeFromHash(hash));
}

function activateRouteLink(link, route) {
  if (link.hasAttribute("data-task-author-chat")) {
    openChatRoute(route, { preservePageRoute: true });
    return;
  }
  void go(isProjectSettings(route.route) ? route.route : route, { trigger: link, newEntry: link.hasAttribute("data-task-search-result") });
}

function routeLinkHash(link) {
  if (!link || link.hasAttribute("download") || (link.target && link.target !== "_self")) return;
  const url = new URL(link.href, location.href);
  if (url.origin !== location.origin || url.pathname !== location.pathname || url.search !== location.search) return;
  return url.hash.startsWith("#/") ? url.hash : null;
}

// Every route is one of these surfaces: the inbox (the landing route), a
// project, a workspace, a branch, a task, a capture's decision page, a device's
// settings, App settings, or the holding screen a pre-redesign URL waits on. A
// device's dashboard is not one: it opens in a dialog over any of them.
const VIEWS = {
  account: renderAppSettings,
  device: renderDeviceSettingsPage,
  inbox: renderInbox,
  project: renderProject,
  branch: renderBranch,
  workspace: renderWorkspace,
  task: renderTask,
  trackerTask: renderTrackerTask,
  capture: renderCaptureDecision,
  resolve: renderResolving,
};

// The device the terminals were last taken to for a route. A route change is
// one of the two ways the machine the shells type at moves (a home move is the
// other), and only a change: re-pointing a socket that is already on the right
// device would drop every open tab for nothing.
let terminalRouteDeviceId = null;

function followRouteDevice() {
  // A link still being looked up names no machine yet and mounts no surface:
  // taking the terminals home for that beat and back again when the feed answers
  // would drop the socket twice over one navigation.
  if (App.route.name === "resolve") return;
  const deviceId = terminalDeviceId();
  if (deviceId === terminalRouteDeviceId) return;
  // A machine that cannot answer takes nothing: the shells stay where they are,
  // and this stays unrecorded so the next render — the one after that machine
  // lands — takes them.
  if (followTerminalDevice()) terminalRouteDeviceId = deviceId;
}

/**
 * Take the mounted view down: its read, and its own client-side resources
 * (terminal panes, their ResizeObservers and window listeners).
 *
 * The server PTYs persist — dispose never closes them. Every render runs this
 * before the next view claims #root, and so does the gate when it takes #root
 * back from a view whose machine has gone.
 *
 * The route guard goes with the view that set it. Left standing, it is asked
 * again for the navigation the NEXT view makes — the resolve hop moving on to
 * the work item it just found — and a veto there strands the reader on a
 * holding screen with nowhere to go.
 */
export function unmountView() {
  dropPage();
  hideDeviceDialog();
}

function dropPage() {
  disposeFocus?.();
  disposeFocus = null;
  App.routeLeaveGuard = null;
  App.viewFollows = null;
  mountedRoute = null;
  mountedIdentity = null;
  mountedOverGate = false;
  if (App.poll) {
    App.poll.dispose();
    App.poll = null;
  }
  if (App.viewDispose) {
    try {
      App.viewDispose();
    } catch {
      /* a broken teardown must not block navigation */
    }
    App.viewDispose = null;
  }
}

// The page standing in #root, as the route that built it. Null when nothing is
// mounted; the answer to "is the reader already here?".
let mountedRoute = null;
// Which device context the mounted page was built over, as the registry names
// it. A retired machine or a new account mints another, and a page still
// holding the old one is standing over a machine the registry has let go of.
let mountedIdentity = null;
// Whether that page was mounted while the gate held the app, so the shell has
// still to be stood around it.
let mountedOverGate = false;
let disposeFocus = null;
/** Whether taking up this route replaces the page in #root. */
const pageIsChanging = (route) => !sameRoute(mountedRoute, route);

/** Whether two routes name the same standing. Compared field by field rather
 *  than by JSON: a route that has been round-tripped through
 *  `withDeviceOrResolve` carries the same fields in whatever order that built
 *  them, and a key-order difference here would quietly rebuild a page that
 *  never went away. */
function sameRoute(a, b) {
  if (!a || !b) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) => a[key] === b[key]);
}

/** Draw what stands around a page while the app stands on another route. */
function drawnAs(route, draw) {
  const opened = App.route;
  App.route = route;
  draw();
  App.route = opened;
}

/**
 * Stand the reader on App.route unless they already are.
 *
 * A session landing is news about the wire, not about the page (#170): the
 * page in #root painted from the cache and repaints when a write announces, so
 * the gate handing the app back after a reconnect leaves it where it is — its
 * nodes, its scroll and the reader's focus. It is built again only when it is
 * not the page for this route over this machine: nothing is mounted (a gate
 * screen had #root, or the account changed), the route moved, or the machine
 * it was built over was retired since.
 *
 * The terminals still follow the route's machine, which may be the one that
 * has just landed: a render would have taken them there.
 */
export function renderUnlessStanding() {
  if (mountedOverGate) standShellAroundStandingPage();
  if (!routeIsStanding()) {
    render();
    return;
  }
  followRouteDevice();
}

/** Settings opened over a gate screen keep their page, and whatever is
 *  typed in it, when the gate hands the app back. */
function standShellAroundStandingPage() {
  mountedOverGate = false;
  drawnAs(mountedRoute, standAroundPage);
}

/**
 * The mounted route's machine was retired and has landed anew (#171): the page
 * and its shell were built over the context the registry let go of, so they
 * are built again over the one answering now, from the cache.
 *
 * Heard on its own rather than through the gate, which hands the app back only
 * when the last machine answers again: one machine retired while another stays
 * live never takes the app, so nothing else would rebuild the route. A gate
 * screen holding #root rebuilds it on the way out, and a machine that has not
 * landed yet leaves the page as it is.
 */
function restandOverLandedMachine() {
  if (App.gated || !mountedRoute || !sameRoute(mountedRoute, App.route)) return;
  const deviceId = App.route.deviceId;
  if (!deviceId || mountedIdentity === deviceContextIdentity(deviceId)) return;
  if (canAnswer(contextFor(deviceId))) render();
}

const routeIsStanding = () =>
  sameRoute(mountedRoute, App.route) && mountedIdentity === deviceContextIdentity(App.route.deviceId);

/** Whether a route may be drawn. A gate screen owns the page, except that
 *  settings stay reachable from the ones that wait for a device. */
const mayRender = () => !App.gated || Boolean(App.gateScreen);

/** App settings belong to the account and a device's are read from the cache, so
 *  neither needs a device that answers or the shell around it. Every other
 *  route waits behind the gate's own screen. */
function renderOverGate() {
  if (isSettingsEntry(App.route)) return mountOverGate();
  if (!mountedRoute) return; // the gate's screen is up already
  unmountView();
  return App.gateScreen();
}

function mountOverGate() {
  dropPage();
  const mounted = mountPage();
  mountedOverGate = true;
  return mounted;
}

/** A page may take up a neighbouring route itself: a device's settings show
 *  another category without losing what is typed in the last one. */
function pageFollows() {
  if (!App.viewFollows?.(App.route)) return false;
  mountedRoute = { ...App.route };
  return true;
}

export function render() {
  if (!followSpaceLink()) {
    unmountView();
    $("#root").textContent = "Opening project…";
    return;
  }
  const drawn = drawPage();
  settleDeviceDialog();
  return drawn;
}

function drawPage() {
  if (pageFollows()) return;
  if (App.gated && App.gateScreen) return renderOverGate();
  return renderPage();
}

function renderPage() {
  dropPage();
  standAroundPage();
  return mountPage();
}

function standAroundPage() {
  inboxRouteChanged(); // keep the rail tracking the route
  toolbarRouteChanged(); // …and the toolbar naming where you are standing
  // …and the conversation rail and console standing on what this route is OF
  // (core/shell.js). Before the page paints, not after and not by the page: a
  // page that mounted its own rail could forget one, and the task page did.
  standShell(App.route);
  followRouteDevice(); // …and the terminals typing at the machine it names
}

function mountPage() {
  // The shell's grid owns the columns; #root is one cell. A view states its own
  // chrome (`surface` for a full-height work surface, nothing for a reading
  // page), so the outgoing view's never leaks into the incoming one.
  $("#root").className = "";
  mountedRoute = { ...App.route };
  mountedIdentity = deviceContextIdentity(App.route.deviceId);
  const route = App.route;
  const standing = mountedRoute;
  const mounted = (VIEWS[route.name] || renderInbox)({
    isCurrent: () => mountedRoute === standing && App.route === route,
  });
  disposeFocus = mountFocusMemory($("#root"), hashFromRoute(App.route), {
    deviceId: App.route.deviceId || "",
    entityId: App.route.workspaceId || App.route.branchId || App.route.projectId || App.route.id || "",
  });
  return mounted;
}
