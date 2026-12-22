// App shell: shared state, the hash router wiring, and render dispatch.

import { $ } from "./dom.js";
import {
  carryChatPlace, chatPlaceOf, hashFromRoute, routeFromHash, routeHashAlreadyStands, sameChatHost,
  takePushOpenMark, withDeviceOrResolve,
} from "./core/router.js";
import { renderInbox } from "./views/inbox.js";
import { renderBranch } from "./views/branchView.js";
import { renderWorkspace } from "./views/workspaceView.js";
import { renderProject } from "./views/projectView.js";
import { renderTask } from "./views/taskView.js";
import { renderTrackerTask } from "./views/trackerTaskView.js";
import { isSettingsRoute, renderSettingsModal } from "./views/settingsModal.js";
import { renderAppSettings } from "./views/appSettingsPage.js";
import { renderDeviceDashboard } from "./views/deviceDashboard/page.js";
import { renderCaptureDecision } from "./views/captureDecision.js";
import { renderResolving } from "./views/resolving.js";
import { markConsoleTerminal } from "./core/consoleModel.js";
import { inboxRouteChanged } from "./core/inboxShell.js";
import { toolbarRouteChanged } from "./core/toolbar.js";
import { askToOpenLinkedAgent, openChatRoute, recordChatRoute, standChatSubview, standShell } from "./core/shell.js";
import { clearCacheScope } from "./core/cacheScope.js";
import { wipeCache } from "./core/localCache.js";
import { resetTaskWaitingOnHistory } from "./core/taskWaitingOnSupport.js";
import { wipeUiRecords } from "./core/localUiStore.js";
import { resetUiWriters } from "./core/localUiState.js";
import { resetNavigationVisits } from "./core/navigationVisits.js";
import { routeChanged } from "./core/cacheSync.js";
import { canAnswer, contextFor, deviceContextIdentity, onDeviceStateChanged, resetDeviceContexts } from "./core/deviceContexts.js";
import { notifyNavigationCommitted } from "./core/navigationLifetime.js";
import { appSettingsCategory, isAppSettings, isAppSettingsIndex } from "./core/appSettingsRoute.js";
import { isProjectSettings } from "./core/projectSettingsRoute.js";
import { isSettingsEntry, keptSettingsState, restoreSettingsTrigger, settingsReturn, writeSettingsHistory } from "./core/settingsHistory.js";
import { routeProjectKey } from "./core/deviceKey.js";
import {
  focusSettingsHeading, focusSettingsSection, restoreProjectSettingsTrigger,
  leaveProjectSettings, projectSettingsOrigin, projectSettingsReturn, rememberProjectSettingsRail,
  restoreProjectSettingsRail, sameProjectSettings, stateForSettingsSubview, writeProjectSettingsHistory,
} from "./core/projectSettingsHistory.js";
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
  App.deviceTransportPolicy = null;
  App.devices = [];
  resetHttpConnections();
  void resetWriteOperationRuntime().then(() => wipePendingOperations()).catch(() => {});
  resetUiWriters();
  resetNavigationVisits();
  if (isProjectSettings(mountedRoute) || isAppSettings(mountedRoute)) unmountView();
  trackBridgeUpdateDevices([]);
  settingsReturnRoute = { name: "inbox" };
  deletedProjects.clear();
  modalDispose?.();
  modalDispose = null;
  mountedRoute = null;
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
  // Opening a modal, and closing it again, is neither: the reader is still
  // looking at the page under the scrim, and that page does not read again on
  // the way back — so a clear here would be a clear for good.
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
  const previous = App.route;
  rememberSettingsBackground(previous, route);
  const hash = standOn(route);
  if (isProjectSettings(route)) {
    acceptProjectSettings(previous, route, hash, trigger);
    return;
  }
  rememberProjectSettingsRail(route);
  if (isSettingsEntry(route)) {
    writeSettingsHistory(previous, route, hash, { trigger, replaceEntry, backgroundHash: backgroundHashOf(previous) });
    renderSettingsEntry();
    return;
  }
  acceptWorkRoute(hash, entry);
}

function acceptWorkRoute(hash, { newEntry = false, automaticReviewOpening = false }) {
  // Promotion from a workspace task to its default review keeps the current
  // entry a plain visit. A copied URL carries only the saved review target.
  if (automaticReviewOpening) {
    history.replaceState({ taskReviewOpening: hash }, "", hash);
    acceptedHash = null;
    render();
    return;
  }
  if (location.hash !== hash) {
    // Ordinary app moves keep their replacement contract. A destination picker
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

function rememberSettingsBackground(previous, next) {
  // A page can change faces and sources without remounting. Save where it is
  // now so a returned settings panel closes onto the last selected place.
  if (mountedRoute && isSettingsRoute(next) && !isSettingsRoute(previous)) settingsReturnRoute = previous;
}

/** The page a device's settings stand over, which coming back to them stands up again. */
const backgroundHashOf = (route) => isSettingsRoute(route) ? hashFromRoute(settingsReturnRoute) : undefined;

function acceptProjectSettings(previous, route, hash, trigger) {
  writeProjectSettingsHistory(previous, route, hash, { trigger, backgroundHash: backgroundHashOf(previous) });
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
    if (!isSettingsRoute(standing)) focusSettingsHeading();
  });
}

/** Selection checks run synchronously at the commit boundary, after any leave
 * decision and attempt arbitration, before the route or history can change. */
function commitRoute(route, options) {
  if (options?.beforeCommit?.() === false) return false;
  applyRoute(route, options);
  return true;
}

export function go(route, options) {
  const attempt = ++routeAttempt;
  if (chatSubviewTransition(App.route, route)) {
    if (options?.beforeCommit?.() === false) return false;
    setChatAgentView(route.agent, route.agentView);
    return true;
  }
  const guard = App.routeLeaveGuard;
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
  for (const route of [mountedRoute, settingsReturnRoute]) {
    if (route && sameChatHost(App.route, route)) Object.assign(route, place);
  }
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
  history.replaceState(history.state, "", hashFromRoute(App.route));
  rememberChatHistory(App.route);
  rememberProjectSettingsRail(App.route);
  recordChatRoute(App.route);
}

// A deleted project may still be named by a Back or Forward entry, including
// the page underneath an Account or Device settings panel.
const deletedProjects = new Set();
const survivingRoute = route => deletedProjects.has(routeProjectKey(route)) ? { name: "inbox" } : route;

export function returnAfterProjectDeletion(route) {
  deletedProjects.add(routeProjectKey(route));
  if (survivingRoute(App.route) === App.route) return;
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
    && (preserveHash ? routeHashAlreadyStands(location.hash, hash) : location.hash === hash)) return;
  history.replaceState(taskReviewOpening ? { taskReviewOpening } : keptSettingsState(route), "", hash);
  rememberChatHistory(App.route);
}

/** Record a place the standing page has moved to itself, as an entry of its own
 *  so Back returns to the place it left. Like `markRoute`, it draws nothing. */
export function enterPlace(route) {
  const hash = standOn(route);
  if (location.hash === hash) return;
  history.pushState(null, "", hash);
  mountedRoute = { ...App.route };
}

/** The route the URL names.
 *
 *  A pre-redesign `term-<n>` URL also names a terminal, and the canonical URL
 *  it rewrites to has nowhere to keep it — the console is not a tab any more.
 *  So it is handed to the console here, at the one place every URL is read,
 *  and the next console to mount opens on it. */
function readRoute() {
  const { hash, fromPush } = takePushOpenMark(location.hash);
  if (fromPush) {
    // A notification opened this link: its first stand lands on the latest
    // message, and the URL keeps no trace of it (no new history entry).
    askToOpenLinkedAgent();
    history.replaceState(null, "", hash);
  }
  const requested = routeFromHash(hash);
  const surviving = survivingRoute(requested);
  if (surviving !== requested) history.replaceState(null, "", hashFromRoute(surviving));
  const route = restoreProjectSettingsRail(App.route, surviving);
  const settings = route.name === "resolve" ? route.route : route;
  if (isProjectSettings(settings) && settings.section) {
    const canonical = hashFromRoute(settings);
    if (canonical !== hash) history.replaceState(history.state, "", canonical);
  }
  if (route.term) markConsoleTerminal(route.term);
  rememberChatHistory(route);
  rememberProjectSettingsRail(route, { fromHistory: true });
  return route;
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
  if (location.hash !== hash) {
    location.hash = hash;
    return;
  }
  if (!App.gated) standShell(App.route);
}

export function initRouter() {
  App.route = readRoute();
  onDeviceStateChanged(restandOverLandedMachine);
  document.addEventListener("click", followRouteLink);
  window.addEventListener("hashchange", acceptHashChange);
}

async function acceptHashChange() {
  const requestedHash = location.hash;
  if (acceptedHash === requestedHash) {
    acceptedHash = null;
    App.route = readRoute();
    if (mayRender()) render();
    return;
  }
  const attempt = ++routeAttempt;
  const next = survivingRoute(routeFromHash(requestedHash));
  if (isChatHistoryChange(App.route, next)) {
    acceptChatSubview(chatPlaceOf(readRoute()));
    return;
  }
  const allowed = await mayLeaveRoute();
  if (attempt !== routeAttempt || location.hash !== requestedHash) return;
  if (!allowed) {
    history.replaceState(null, "", hashFromRoute(App.route));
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
  if (location.hash === hash) returnTheFocus(previous, route);
}

function returnFromProjectSettings(previous, route) {
  if (sameProjectSettings(previous, route)) {
    if (route.section) focusSettingsHeading();
    else focusSettingsSection(previous.section);
  }
  else if (!isProjectSettings(route) && !isSettingsRoute(route)) restoreProjectSettingsTrigger();
}

function returnFromAppSettings(previous, route) {
  if (isAppSettingsIndex(route)) focusSettingsSection(appSettingsCategory(previous));
  else if (isAppSettings(route)) focusSettingsHeading();
  else if (!isSettingsRoute(route)) restoreSettingsTrigger();
}

/** The modal gives focus back itself, unless the page it opened from was built
 *  again under it. */
function returnFromDeviceSettings(_previous, route) {
  if (!isSettingsRoute(route) && document.activeElement === document.body) restoreSettingsTrigger();
}

const FOCUS_RETURNS = [
  [isProjectSettings, returnFromProjectSettings],
  [isAppSettings, returnFromAppSettings],
  [isSettingsRoute, returnFromDeviceSettings],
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
  void go(isProjectSettings(route.route) ? route.route : route, { trigger: link });
}

function routeLinkHash(link) {
  if (!link || link.hasAttribute("download") || (link.target && link.target !== "_self")) return;
  const url = new URL(link.href, location.href);
  if (url.origin !== location.origin || url.pathname !== location.pathname || url.search !== location.search) return;
  return url.hash.startsWith("#/") ? url.hash : null;
}

// Every route is one of these surfaces: the inbox (the landing route), a
// project, a workspace, a branch, a task, a capture's decision page, a device's
// dashboard, App settings, or the holding screen a pre-redesign URL waits on. A device's
// settings are not here: they open as a modal over whichever of these the
// reader was on.
const VIEWS = {
  account: renderAppSettings,
  deviceDashboard: renderDeviceDashboard,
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
  disposeFocus?.();
  disposeFocus = null;
  App.routeLeaveGuard = null;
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

let settingsReturnRoute = { name: "inbox" };
// The page standing in #root, as the route that built it. Null when nothing is
// mounted; the answer to "is the reader already here?", which is what closing a
// modal has to ask before it rebuilds a page that never went away.
let mountedRoute = null;
// Which device context the mounted page was built over, as the registry names
// it. A retired machine or a new account mints another, and a page still
// holding the old one is standing over a machine the registry has let go of.
let mountedIdentity = null;
// Whether that page was mounted while the gate held the app, so the shell has
// still to be stood around it.
let mountedOverGate = false;
let disposeFocus = null;
// The open modal's teardown, which is NOT App.viewDispose: that slot belongs to
// the page underneath, and a modal that claimed it would tear that page down.
let modalDispose = null;

/** Whether taking up this route replaces the page in #root. A settings route
 *  lays a modal over the page instead, and a route the mounted page is already
 *  standing on is a modal closing back onto it. */
const pageIsChanging = (route) => !isSettingsRoute(route) && !sameRoute(mountedRoute, route);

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

/**
 * A device's settings open OVER the page the reader was on.
 *
 * A URL may still name one for a deep link. Landing on one cold has no page
 * under it, so the page it will close back to is stood up first: closing lands
 * somewhere real, and the frame behind the scrim is never bare.
 */
function openSettingsOver() {
  if (modalDispose && mountedRoute) return; // already open — the modal owns which section shows
  const returned = settingsReturn() ?? projectSettingsReturn();
  standPageUnderSettings(returned?.backgroundHash);
  modalDispose ??= renderSettingsModal(settingsReturnRoute, { returnTriggerId: returned?.id });
}

function standPageUnderSettings(returnedHash) {
  const background = returnedHash ? routeFromHash(returnedHash) : settingsReturnRoute;
  const surviving = survivingRoute(background);
  const isStanding = mountedRoute && surviving === background && (!returnedHash || sameRoute(mountedRoute, surviving));
  if (!isStanding) drawnAs(surviving, renderPage);
}

/** Draw a page under a modal, or its shell, while the app stands on another route. */
function drawnAs(route, draw) {
  const opened = App.route;
  App.route = route;
  draw();
  App.route = opened;
}

/** Shut the modal, and say whether there was one. */
function closeSettings() {
  if (!modalDispose) return false;
  modalDispose();
  modalDispose = null;
  return true;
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

/** App settings opened over a gate screen keeps its page, and whatever is typed
 *  in it, when the gate hands the app back. */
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

/** Whether a route may be drawn. A gate screen owns the page, except that App
 *  settings stays reachable from the ones that wait for a device. */
const mayRender = () => !App.gated || Boolean(App.gateScreen);

/** App settings belongs to the account, so it needs no device and none of the
 *  shell around it, and a device's settings open over either screen. Every
 *  other route waits behind the gate's own screen. */
function renderOverGate() {
  if (isSettingsRoute(App.route)) return openSettingsOverGate();
  if (closeSettings() && routeIsStanding()) return;
  return standOverGate(App.route);
}

function openSettingsOverGate() {
  if (modalDispose) return;
  const returned = settingsReturn();
  const background = returned?.backgroundHash && survivingRoute(routeFromHash(returned.backgroundHash));
  if (background && !sameRoute(mountedRoute, background)) drawnAs(background, () => standOverGate(background));
  modalDispose = renderSettingsModal(mountedRoute || { name: "inbox" }, { returnTriggerId: returned?.id });
}

function standOverGate(route) {
  settingsReturnRoute = { ...route };
  if (isAppSettings(route)) return mountOverGate();
  if (!mountedRoute) return; // the gate's screen is up already
  unmountView();
  return App.gateScreen();
}

function mountOverGate() {
  unmountView();
  const mounted = mountPage();
  mountedOverGate = true;
  return mounted;
}

export function render() {
  if (App.gated && App.gateScreen) return renderOverGate();
  if (isSettingsRoute(App.route)) {
    openSettingsOver();
    return;
  }
  // Closing a modal is not a navigation: the page under it never left, so it is
  // not built again around the same rail, the same reads and the same scroll.
  // Unless its machine was retired while the modal was open (#171): the page
  // under it stands over a context the registry has let go of.
  if (closeSettings() && routeIsStanding()) return;
  return renderPage();
}

function renderPage() {
  unmountView();
  standAroundPage();
  return mountPage();
}

function standAroundPage() {
  settingsReturnRoute = { ...App.route };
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
    isCurrent: () => mountedRoute === standing && (App.route === route || isSettingsRoute(App.route)),
  });
  disposeFocus = mountFocusMemory($("#root"), hashFromRoute(App.route), {
    deviceId: App.route.deviceId || "",
    entityId: App.route.workspaceId || App.route.branchId || App.route.projectId || App.route.id || "",
  });
  return mounted;
}
