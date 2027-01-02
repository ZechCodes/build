// The view area's toolbar: where you are standing, how to go somewhere else,
// and what the work you are standing in is doing.
//
// Project ancestry stays tied to the active route. The Agents control opens a
// menu of the standing project's agents and workspaces, focused inside the
// activating gesture, with persistence following the interaction.
//
// It also owns the global search (core/globalSearch.js), which looks through
// the same snapshot: the Inbox borrows it for its Search button, and Ctrl+K or
// ⌘K opens it in the middle of the window.
//
// Right: a slot the standing view can fill with its own verb — a branch's
// Done, say. The working-time ticker
// and the diffstat used to sit beside it too; they pin above the agent rail's
// composer now instead (core/agentRail.js) — a fact about the work item, read
// beside the conversation about it rather than in a bar that outlives every
// view.
//
// The toolbar outlives views (it is the shell's row, not a view's), so it
// mounts once and repaints from the feed and the route. The verb slot is the
// one piece of it a view owns: `setToolbarVerb`/`clearToolbarVerb` register
// and release a paint function the view supplies, called every repaint —
// including poll-driven ones the toolbar itself would otherwise skip, since a
// verb like Done carries its own in-flight/open-menu state that must survive
// a tick it has nothing new to say.

import { loadInboxCreate } from "./appChunks.js";
import { ChunkUnavailable } from "./loadChunk.js";
import { $ } from "../dom.js";
import { App, go } from "../app.js";
import { onDevicesChanged } from "../devices.js";
import { subscribeFeed } from "./taskFeed.js";
import { projectDeviceName } from "./projectDevice.js";
import { notifyError } from "./notify.js";
import { openCreateWorkspaceWizard } from "./createWorkspaceWizard.js";
import { readCreateWorkspaceTargets, followCreateWorkspaceTargets } from "./createWorkspaceTargets.js";
import { toolbarIdentity } from "./toolbarModel.js";
import { projectNameOf } from "./inboxProjects.js";
import { filterByDevice } from "./deviceFilter.js";
import { deviceKey, routeProjectKey, routeWorkspaceKey } from "./deviceKey.js";
import { creationDevice } from "./deviceContexts.js";
import { deviceView } from "./feedMerge.js";
import { messageOf } from "./text.js";
import { uiAddress, watchUiState } from "./localUiState.js";
import { patchList } from "./patchList.js";
import { toolbarHtml, patchToolbarProjectIdentity } from "./toolbarRender.js";
import { navigationCatalog } from "./navigationModel.js";
import { agentMenuModel, createHeldOrder, workspaceNewAgentRoute } from "./agentMenuModel.js";
import { agentMenuEntries, agentMenuShellHtml, agentSearchLabel } from "./agentMenuView.js";
import { everyAgentRow } from "./inboxConversations.js";
import { createGlobalSearch } from "./globalSearch.js";
import { globalSearchSources } from "./globalSearchSources.js";
import { isSearchShortcut } from "./searchShortcut.js";
import { pickAgent } from "./agentPick.js";
import { openConversation, openConversationPage } from "./conversationHost.js";
import { mountNavigationVisits } from "./navigationVisits.js";
import { followNavigationTaskUnread } from "./navigationTaskUnread.js";
import { setPanelOpen } from "./layoutController.js";
import { navigationSelectionTarget, projectReturnTarget } from "./navigationRoutes.js";
import { leaveProjectSettings } from "./projectSettingsHistory.js";
import { isProjectSettings, projectWorkspacesRoute } from "./projectSettingsRoute.js";
import { hashFromRoute, routeFromHash } from "./router.js";
import { mountMeasuredHeight } from "./measuredInset.js";
import { standsOnProjectCheckout } from "./workspaceModel.js";
import "../styles/shell.css";
import { workspaceLockState, paintWorkspaceLock } from "./workspaceLock.js";
import { watchWorkspaceLockSupport } from "./workspaceLockSupport.js";
import "../styles/workspace-lock.css";
import { subscribeCache } from "./localCache.js";
import { NO_REVIEW_SUPPORT, readReviewSupport, reviewSupportAddress } from "./taskReviewSupport.js";

import { followEnvironmentNavigation } from "./environmentNavigation.js";
import { projectBadgeIdentity, projectEnvironmentIdentity } from "./environmentIdentity.js";

import { closeWorkspaceActions, paintWorkspaceActions } from "./toolbarWorkspaceActions.js";
import { positionToolbarPopup, watchToolbarPopup } from "./toolbarPopup.js";

const SCOPE_ADDRESS = uiAddress({ view: "toolbar", kind: "filter", sub: "project" });
const MENU_ADDRESS = uiAddress({ view: "toolbar", kind: "menu", sub: "jump" });
const AGENTS_CONTROL = '[data-select="agents"]';

// Every machine's rows: where you are standing, and what the project menu lists.
let feed = { items: [], projects: [] };
// The same snapshot narrowed to the machines the picker is showing. Only the
// list of places to GO is narrowed — the bar names the project you are in
// whether or not the filter shows it.
let shownFeed = feed;
// The account-wide name of the scoped project (core/deviceKey.js), never the
// bare id: every machine mints a `proj-1`, and the menu lists them all.
let scopedProjectKey = null;
// Each project's workspaces as its own machine last listed them, by project
// key — two machines' `proj-1` are two projects with two sets.
const workspacesByProject = new Map();
let open = null; // The active picker, including its trigger, scope and query.
let mounted = false;
let paintedIdentity = null; // what the bar's OWN markup was last built from — see paint()
let verbRender = null; // (host) => void, the standing view's own verb-slot paint
let scopeRecord = null;
let menuRecord = null;
let scopeReady = false;
let unsubscribeFeed = null;
let toolbarReady = Promise.resolve();
let toolbarRun = 0;
let lockDeviceId = null;
let lockSupported = false;
let stopLockSupport = null;
let reviewDeviceId = null;
let reviewSupport = NO_REVIEW_SUPPORT;
let stopReviewSupport = null;
let stopToolbarMeasurement = null;
let returnRead = 0;
let visitTracker = null;
let visits = [];
let watchedTasks = null;
let creationTargets = {support:{}};
let stopCreationTargets = null;
let environmentNavigation = {};
let environmentWatcher = null;
let search = null; // the one global search, built when first wanted

function watchCreationTargets(run) {
  let pending = Promise.resolve();
  const read = () => {
    const next = pending.then(async () => {
      if (!mounted || run !== toolbarRun) return;
      const targets = await readCreateWorkspaceTargets();
      if (mounted && run === toolbarRun) creationTargets = targets;
    });
    pending = next.catch(() => {});
    return pending;
  };
  stopCreationTargets = followCreateWorkspaceTargets(() => { void read(); });
  return read();
}

function supportsCreationShortcut() {
  const deviceId = scopedProject()?.deviceId || App.route.deviceId;
  return deviceId ? creationTargets.support?.[deviceId] === true : Object.values(creationTargets.support || {}).some(Boolean);
}


function watchStandingReviewSupport() {
  const deviceId = App.route.name === "workspace" ? App.route.deviceId : null;
  if (deviceId === reviewDeviceId) return;
  stopReviewSupport?.();
  reviewDeviceId = deviceId;
  reviewSupport = NO_REVIEW_SUPPORT;
  if (!deviceId) return;
  let disposed = false;
  let reading = 0;
  const read = async () => {
    const token = ++reading;
    const support = await readReviewSupport(deviceId);
    if (disposed || token !== reading) return;
    reviewSupport = support;
    paint();
  };
  const stop = subscribeCache(reviewSupportAddress(deviceId), () => void read());
  stopReviewSupport = () => { disposed = true; stop(); };
  void read();
}

function watchStandingLockSupport() {
  const deviceId = App.route.name === "workspace" ? App.route.deviceId : null;
  if (deviceId === lockDeviceId) return;
  stopLockSupport?.();
  lockDeviceId = deviceId;
  lockSupported = false;
  stopLockSupport = deviceId ? watchWorkspaceLockSupport(deviceId, (supported) => {
    lockSupported = supported;
    paint();
  }) : null;
}

function standingWorkspace() {
  return (workspacesByProject.get(routeProjectKey(App.route)) || [])
    .find((row) => row.id === App.route.workspaceId);
}

function standingWorkspaceLock() {
  const workspace = standingWorkspace();
  return workspaceLockState(workspace && { ...workspace, deviceId: App.route.deviceId }, lockSupported);
}


/** Register the standing view's verb-slot content — called every repaint the
 *  toolbar does, poll-driven ticks included, so the caller's own function must
 *  be idempotent the way core/views/branchView.js's `paintFinish` already is
 *  (skip when nothing changed, freeze while a menu is open or an action is in
 *  flight). Repaints immediately so the slot fills without waiting for the
 *  next tick. */
export function setToolbarVerb(render) {
  verbRender = render;
  paintVerb();
}

/** Release the verb slot — a view calls this from its own teardown. Only the
 *  view that set it can clear it: an async clear racing a newer view's set
 *  (a fast back-to-back navigation) must not blank a slot that is no longer
 *  this caller's to own. */
export function clearToolbarVerb(render) {
  if (verbRender !== render) return;
  verbRender = null;
  paintVerb();
}

function paintVerb() {
  const host = $("#tb-verb");
  if (!host) return;
  if (verbRender) verbRender(host);
  else host.innerHTML = "";
}

/** The projects the menu offers to move to: every machine's, or one machine's
 *  while the picker is filtering the rail. */
const projectsOf = () => shownFeed.projects || [];
/** A project by its account-wide name, from every machine's — the project you
 *  are standing in is yours to name whether or not the menu is listing it. */
const projectFor = (projectKey) => (feed.projects || []).find((project) => project.projectKey === projectKey) || null;
/** What a project is called (core/inboxProjects.js), and "" for no project at
 *  all. */
const nameOf = (project) => (project ? projectNameOf(project) : "");

/** The project the menu is scoped to: where you are standing, else the last
 *  place you stood, else the first project the account knows. */
function scopedProject() {
  return scopedProjectKey ? projectFor(scopedProjectKey) : projectsOf()[0] || null;
}

function rememberScope(projectKey) {
  if (!projectKey || projectKey === scopedProjectKey) return Promise.resolve();
  const saved = scopeRecord ? scopeRecord.write({ projectKey }) : Promise.resolve();
  scopedProjectKey = projectKey;
  return saved;
}

/** One project's workspaces, off the cache the feed is a view over. The rows
 *  are already stamped with the machine they are on (core/feedMerge.js), so a
 *  row the bar lists and a row the rail lists are the same row.
 *
 *  Whole rows, directory tabs and all: the daemon writes one workspace shape
 *  (`workspace_json`) and `workspace.list` and `workspace.get` both answer in
 *  it, so the list is not a summary of the read this used to make beside it.
 *  A bridge that ever summarized its list would have to say so in its greeting
 *  — a tab strip quietly emptying is not something to read a workspace back
 *  one at a time against.
 *
 *  The project's own checkout is never a place to go
 *  (core/workspaceModel.js), whatever an older bridge on that machine listed. */
function workspaceRows(deviceId, projectId) {
  const project = projectFor(deviceKey(deviceId, projectId));
  return (deviceView(feed, deviceId).workspaces || [])
    .filter((workspace) => workspace.project_id === projectId)
    .filter((workspace) => !standsOnProjectCheckout(workspace, project));
}

/** Take up the workspace menu for one project. Nothing is read: the pass and
 *  the board pushes fill the workspace list, and this is the bar's own view of
 *  it. A project whose machine has never been read lists nothing, and lists
 *  something the moment that machine's records land. */
function loadWorkspaces(project, { repaint = true } = {}) {
  if (!project?.projectKey) return;
  workspacesByProject.set(project.projectKey, workspaceRows(project.deviceId, project.id));
  if (repaint) paint();
}

/** The project the route is standing in, as the workspace reads need it: the
 *  route is the authority on which machine and which project, whether or not
 *  the feed has arrived yet. */
const routeProject = () => ({
  id: App.route.projectId,
  deviceId: App.route.deviceId,
  projectKey: routeProjectKey(App.route),
});

/** Read the workspaces of the project the route is standing in, when the route
 *  is standing in a workspace at all. Every way into a route runs this. */
const loadStandingWorkspaces = () => {
  if (App.route.name === "workspace") loadWorkspaces(routeProject());
};

// ---- the bar ----------------------------------------------------------------

function identity() {
  return toolbarIdentity(App.route, {
    ...feed,
    workspaces: workspacesByProject.get(routeProjectKey(App.route)) || [],
  });
}

/** Repaint the bar. `entering` says the paint follows a navigation (a route the
 *  shell just entered, or the mount); every other paint is a poll landing.
 *
 *  Only a navigation re-scopes the menu. A poll must not: while you stand on one
 *  project's branch you can pick another project in the switcher, and a feed
 *  tick two seconds later would otherwise re-derive the scope from the route you
 *  are still standing on and hand the menu back to that project — the pick would
 *  never survive long enough to be acted on. Your pick stands until you move. */
function paint({ entering = false } = {}) {
  watchStandingLockSupport();
  watchStandingReviewSupport();
  const host = $("#toolbar");
  if (!host || !scopeReady) return;
  const standing = identity();
  // Navigating into a work item scopes the menu to its project — the toolbar
  // reads as one sentence, so the two halves can never name different projects.
  // A route that names a project but no work item scopes it too: that is where
  // a project link lands now, since a project's own checkout is not a surface
  // (core/router.js).
  if (entering) scopeToRoute(standing.projectKey || routeProjectKey(App.route));
  const shown = shownIdentity(standing);
  drawToolbar(host, shown, entering);
  patchToolbarProjectIdentity(host, shown);

  paintWorkspaceLock(host, shown.workspaceLock, () => { if (mounted) paint(); });
  paintWorkspaceActions(host, standing.kind === "workspace" ? standingWorkspace() : null, reviewSupport, closeMenu);
  paintVerb();
  if (open) paintMenu();
  updateProjectReturnLink(host);
}

function scopeToRoute(key) {
  if (!key) return;
  void rememberScope(key);
  scopedProjectKey = key;
}

function drawToolbar(host, shown, entering) {
  const { deviceName, environmentIdentity, projectBadge, workspaceLock, ...structure } = shown;
  const signature = JSON.stringify(structure);
  if (!entering && signature === paintedIdentity && host.querySelector(".toolbar")) return;
  paintedIdentity = signature;
  host.innerHTML = toolbarHtml(shown);
  wireToolbar(host);
  stopToolbarMeasurement?.();
  stopToolbarMeasurement = mountMeasuredHeight(host, host.closest("#view"), "--toolbar-h");
}

/** What the bar draws for where the route stands: the project (the scoped one
 *  where the route names none), the kind and the work item's label. */
const currentHash = () => {
  const hash = window.location.hash;
  return hash && hashFromRoute(routeFromHash(hash)) === hashFromRoute(App.route) ? hash : hashFromRoute(App.route);
};

const shownIdentity = (standing) => ({
  project: standing.project,
  kind: standing.kind,
  label: standing.label,
  route: App.route,
  currentHash: currentHash(),
  deviceName: projectDeviceName(App.route, App.devices),
  environmentIdentity: projectEnvironmentIdentity(projectFor(standing.projectKey), feed.projects, { ...environmentNavigation, devices: App.devices }),
  projectBadge: projectBadgeIdentity(projectFor(standing.projectKey)),
  workspaceLock: standing.kind === "workspace" ? standingWorkspaceLock() : null,
});

const standingProject = () => ({ id: App.route.projectId, deviceId: App.route.deviceId });
const plainActivation = (event) => !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && event.button === 0;

function wireToolbar(host) {
  const control = host.querySelector(AGENTS_CONTROL);
  if (control) wireAgentsControl(control);
  const project = host.querySelector("[data-project-return]");
  if (project) project.onclick = (event) => {
    if (!plainActivation(event)) return;
    event.preventDefault();
    void openProjectPage(standingProject());
  };
  for (const link of host.querySelectorAll('.tb-breadcrumbs a[aria-current="page"]')) link.onclick = (event) => {
    if (plainActivation(event)) event.preventDefault();
  };
}

function wireAgentsControl(control) {
  if (open && !open.borrowed) {
    open.trigger = control;
    control.setAttribute("aria-expanded", "true");
  }
  control.onclick = (event) => {
    event.stopPropagation();
    // A menu on the page puts the floating panel away.
    setPanelOpen(false);
    togglePicker(control);
  };
}

function visibleElement(element) {
  if (!element?.isConnected || element.closest("[hidden], [inert]")) return null;
  return element.checkVisibility?.({ visibilityProperty: true }) === false ? null : element;
}

const panelOpener = () => visibleElement($("#inbox-open"));
const pickerAnchor = () => visibleElement(open?.trigger) || $("#toolbar");

/**
 * The Agents menu of the standing project, opened from another control. It
 * belongs to that control while it is open, so it is never saved to be restored
 * under the bar.
 */
export const openAgentsMenu = (trigger) => togglePicker(trigger, { borrowed: true });

function togglePicker(trigger, { borrowed = false } = {}) {
  closeWorkspaceActions();
  if (trigger && open?.trigger === trigger) {
    closeMenu({ restoreFocus: true });
    return;
  }
  removeMenu(false);
  // Focus precedes IndexedDB and animation to summon the touch keyboard.
  openPicker(trigger, { focus: true, borrowed });
  saveOpenMenu();
}

// ---- the global search ------------------------------------------------------

const searchSources = () => globalSearchSources({
  feed, catalog: globalCatalog(), taskLists: watchedTasks?.taskLists(),
  options: { ...environmentNavigation, devices: App.devices, route: App.route, visits },
});

const openSearchedConversation = ({ target }) => {
  openConversation(target);
  return $("#conversation-host");
};

function openSearchedDestination({ target: selected }) {
  void navigateToSelection(selected);
}

const SEARCH_RESULT_ACTIONS = {
  agent: openSearchedConversation,
  task: openSearchedConversation,
  project: openSearchedDestination,
  workspace: openSearchedDestination,
};

const globalSearch = () => search ??= createGlobalSearch({
  sources: searchSources, choose: (row) => SEARCH_RESULT_ACTIONS[row.kind](row),
});

/** The search as a panel for the Inbox's Search button. */
export const mountInboxSearch = (button) => globalSearch().mountInline(button);

const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), .cm-editor, .monaco-editor, .xterm, .terminal, .term-screen, .console-pane, [data-terminal]';

/** Another dialog has the window. The workspace picker gives way instead. */
const heldByDialog = () => [...document.querySelectorAll('[aria-modal="true"], dialog[open]')]
  .some((dialog) => dialog !== open?.element && !dialog.matches(".global-search-dialog") && visibleElement(dialog));

function onSearchShortcut(event) {
  if (heldByDialog()) return;
  event.preventDefault();
  if (open) closeMenu({ restoreFocus: true });
  globalSearch().openCentered();
}

const isCreationShortcut = (event) => (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "n"
  && !event.altKey && !event.isComposing && !event.defaultPrevented;

function onCreationShortcut(event) {
  if (event.target.closest?.(EDITABLE) || document.activeElement?.closest(EDITABLE)) return;
  if (document.querySelector('[role="dialog"]:not([hidden]), dialog[open]') || !supportsCreationShortcut()) return;
  event.preventDefault();
  openCreate({ fromShortcut: true });
}

function onGlobalShortcut(event) {
  if (isSearchShortcut(event)) onSearchShortcut(event);
  else if (isCreationShortcut(event)) onCreationShortcut(event);
}

function updateProjectReturnLink(host) {
  const link = host.querySelector("[data-project-return]");
  if (!link) return;
  const read = ++returnRead;
  const route = App.route;
  void projectReturnTarget(standingProject(), { route, currentHash: currentHash() }).then((target) => {
    if (read === returnRead && link.isConnected && App.route === route) link.href = target.hash;
  });
}

/** Explicit project ancestry returns to its saved face; a self-link does nothing. */
async function openProjectPage(project) {
  const standing = App.route;
  if (open) closeMenu({ restoreFocus: true });
  if (!project) return;
  const target = await projectReturnTarget(project, { route: standing, currentHash: currentHash() });
  if (App.route !== standing || target.current) return;
  if (!isProjectSettings(standing) || !leaveProjectSettings()) go(target.route);
}

// ---- the menu each selector opens -------------------------------------------

function menuShell() {
  const element = document.createElement("div");
  element.className = "tbmenu tb-picker";
  element.setAttribute("role", "dialog");
  element.setAttribute("aria-modal", "true");
  element.setAttribute("aria-label", "Agents");
  document.body.append(element);
  return element;
}

// Active interaction has to settle before its asynchronous persistence echo.
function persistMenu(value) {
  if (menuRecord) void menuRecord.write(value);
}

function closeMenu({ restoreFocus = false, persist = true } = {}) {
  removeMenu(restoreFocus);
  if (persist) persistMenu({ open: false });
}

function removeMenu(restoreFocus) {
  if (!open) return;
  const { trigger, previousFocus, dismiss, element } = open;
  trigger?.setAttribute("aria-expanded", "false");
  dismiss();
  element.remove();
  open = null;
  if (restoreFocus) restorePickerFocus(trigger, previousFocus);
}

function restorePickerFocus(trigger, previousFocus) {
  const fallback = previousFocus === document.body ? panelOpener() : visibleElement(previousFocus);
  const target = visibleElement(trigger) || fallback || panelOpener();
  target?.focus({ preventScroll: true });
}

const localScopeKey = () => routeProjectKey(App.route) || scopedProject()?.projectKey || null;

function openPicker(trigger, { query = "", projectKey = localScopeKey(), focus = false, borrowed = false }) {
  const element = menuShell();
  open = { element, trigger, query, projectKey, borrowed, previousFocus: document.activeElement,
    order: createHeldOrder(), showBackground: false };
  open.dismiss = watchToolbarPopup(element, pickerAnchor,
    (restoreFocus) => closeMenu({ restoreFocus }), { trigger: () => open?.trigger });
  trigger?.setAttribute("aria-expanded", "true");
  mountMenuShell(scopedGroup());
  if (focus) open.element.querySelector(".tb-filter").focus();
  paintMenu();
}

// Records written before the Agents menu name the workspace menu it replaced.
const SAVED_MENUS = ["agents", "workspace"];

/** The query a saved menu was left with, if it stood in this project. Older
 *  navbar records could hold a browsed one. */
function savedQuery(saved, projectKey) {
  const local = saved.select === "agents" || saved.list === "workspaces";
  return local && saved.projectKey === projectKey && typeof saved.query === "string" ? saved.query : "";
}

function applyMenuRecord(saved) {
  // The active gesture owns its dialog. A stale persistence echo cannot rescope it.
  // Older records could hold the global list, which is the search's now.
  if (open || !scopeReady || !saved?.open || !SAVED_MENUS.includes(saved.select)) return;
  const anchor = visibleElement($("#toolbar")?.querySelector(AGENTS_CONTROL));
  if (!anchor) return;
  const projectKey = localScopeKey();
  openPicker(anchor, { query: savedQuery(saved, projectKey), projectKey });
}

function saveOpenMenu() {
  if (open.borrowed) return;
  const { query, projectKey } = open;
  persistMenu({ open: true, select: "agents", query, projectKey });
}

/// The open menu's agents and workspaces. Repainted in place as the query
/// changes and as the feed moves, so a menu left open does not go stale, and
/// kept in the order it opened with (core/agentMenuModel.js).
///
/// The frame is built once, and only the rows are reconciled — matched by the
/// agent or workspace each one names. So the box
/// being typed into is never replaced, the caret in it never moves, and a feed
/// tick under an open menu redraws only the rows that actually changed.
function paintMenu() {
  if (!open) return;
  const group = scopedGroup();
  const { query, order, showBackground, finishedOpen } = open;
  const model = agentMenuModel({
    workspaces: group?.workspaces, agents: menuAgents(), currentKey: routeWorkspaceKey(App.route),
    visits, order, query, showBackground,
  });
  open.bestMatch = model.bestMatch;
  reconcileMenuRows(agentMenuEntries(model, {
    searching: Boolean(query.trim()), finishedOpen: Boolean(finishedOpen), listed: group?.roster.present,
    project: group,
  }));
  updateMenuFrame(group);
  positionToolbarPopup(open.element, pickerAnchor());
}

const NEW_AGENT = "[data-new-agent]";
const entryOf = (node) => node?.closest(".tbmenu-list [data-key]");

/** The rows the arrows walk. A row's new-agent button is reached with Tab. */
const pickerRows = (list) => [...list.querySelectorAll(`a[href]:not(${NEW_AGENT})`)];

/** What takes the focus of a redrawn control: the same control in its entry's
 *  new row, else that row's first link. */
function focusReplacement(list, focused, key) {
  const links = [...list.querySelectorAll("a[href]")].filter((link) => entryOf(link).dataset.key === key);
  return links.find((link) => link.matches(NEW_AGENT) === focused.matches(NEW_AGENT)) || links[0];
}

function reconcileMenuRows(entries) {
  const list = open.element.querySelector(".tbmenu-list");
  const scroll = list.scrollTop;
  const focused = document.activeElement;
  const key = list.contains(focused) ? entryOf(focused)?.dataset.key : null;
  patchList(list, entries, { keyOf: (entry) => entry.key, render: (entry) => entry.html });
  if (key && document.activeElement !== focused) {
    (focusReplacement(list, focused, key) || open.element.querySelector(".tb-filter")).focus({ preventScroll: true });
  }
  list.scrollTop = scroll;
}

function updateMenuFrame(group) {
  open.element.querySelector("[data-manage-workspaces]").hidden = !group;
  updateScopedSearchLabel(group);
}

function mountMenuShell(group) {
  const { element } = open;
  element.innerHTML = agentMenuShellHtml(group, open.query);
  element.onclick = onMenuClick;
  element.onkeydown = onMenuKeydown;
  element.querySelector(".tb-filter").oninput = (event) => {
    open.query = event.target.value;
    paintMenu();
    saveOpenMenu();
  };
  element.querySelector("[data-background-agents]").onchange = (event) => {
    open.showBackground = event.target.checked;
    paintMenu();
  };
}

/** Go to a chosen place, unless the reader stands there or has moved on. */
async function navigateToSelection(selected) {
  const route = App.route;
  const target = await navigationSelectionTarget(selected, { route, currentHash: currentHash() });
  if (App.route === route && !target.current) await navigateDestination(target.route, selected);
}

/** Take the chosen row, unless its agent has gone since it was listed. */
function chooseAgent(element) {
  const row = menuAgents().find((agent) => agent.key === element.dataset.agent);
  closeMenu({ restoreFocus: true });
  if (!row) {
    notifyError("Agent is no longer available.", "Open Agents again to see who is working.");
    return;
  }
  pickAgent(row);
}

/** Open a new agent's composer on its workspace's page, wherever the reader is. */
function pickNewAgent(element) {
  // Read again, in case the workspace has gone or stopped taking agents.
  const row = scopedGroup()?.workspaces.find((candidate) => candidate.key === element.dataset.newAgent);
  const route = row && workspaceNewAgentRoute(row.workspace);
  closeMenu({ restoreFocus: true });
  if (route) void openConversationPage(route, go);
  else notifyError("An agent can't be added there now.", "Open Agents again to see what is available.");
}

/** The Inbox's new-agent form, on this menu's project. It starts on the project
 *  and also offers its workspaces, or a new one. Closing it gives the focus
 *  back to where closing the menu put it. */
async function openNewAgentForm() {
  const { projectKey } = open;
  const run = toolbarRun;
  closeMenu({ restoreFocus: true });
  const anchor = document.activeElement;
  try {
    const { openInboxCreate } = await loadInboxCreate();
    if (!mounted || run !== toolbarRun || open || search?.isOpen()) return;
    const { projects, workspaces, items, runs } = feed;
    openInboxCreate("agent", {
      projects, workspaces, items, runs, projectKey, anchor, environmentNavigation, devices: App.devices,
      getProjects: () => feed.projects, deviceId: creationDevice(),
      navigate: (route) => openConversationPage(route, go),
    });
  } catch (error) {
    if (!(error instanceof ChunkUnavailable)) notifyError("Could not open the new agent form", messageOf(error));
  }
}

function pickWorkspace(element) {
  const selected = scopedGroup()?.workspaces.find((candidate) => candidate.key === element.dataset.workspace);
  closeMenu({ restoreFocus: true });
  if (!selected) {
    notifyError("Workspace is no longer available.", "Use the project breadcrumb to return to the project.");
    return;
  }
  void navigateToSelection(selected);
}

function destinationStillAvailable(destination) {
  const available = navigationCatalog(feed, { includeFinished: destination.status === "finished" }).destinations
    .some((row) => row.kind === destination.kind && row.key === destination.key);
  if (!available) notifyError("Destination is no longer available.", "Use the project breadcrumb to return to the project.");
  return available;
}

async function navigateDestination(route, destination) {
  const accepted = await go(route, { newEntry: true, beforeCommit: () => destinationStillAvailable(destination) });
  if (accepted === false) return;
  const hash = hashFromRoute(route);
  requestAnimationFrame(() => {
    if (hashFromRoute(App.route) !== hash) return;
    setPanelOpen(false);
    // A search or menu opened since the choice is where the reader is typing.
    if (open || search?.isOpen()) return;
    // #root is the persistent main landmark. Cache-first async renderers may
    // replace headings after navigation has already been accepted.
    const target = $("#root");
    if (!target) return;
    target.setAttribute("tabindex", "-1");
    target.focus({ preventScroll: true });
  });
}

function cycleMenuTab(event) {
  const controls = [...open.element.querySelectorAll("*")]
    .filter((node) => node.matches('input, button:not(:disabled), a[href]') && !node.closest("[hidden]"));
  const index = controls.indexOf(document.activeElement);
  const step = event.shiftKey ? -1 : 1;
  event.preventDefault();
  controls[(index + step + controls.length) % controls.length]?.focus();
}

const ROW_STEPS = { ArrowDown: 1, ArrowUp: -1 };

/** Up and Down walk the rows, around the ends, and never move the search caret. */
function movePickerFocus(event) {
  const step = ROW_STEPS[event.key];
  if (!step) return;
  event.preventDefault();
  const rows = pickerRows(open.element.querySelector(".tbmenu-list"));
  if (!rows.length) return;
  const at = rows.findIndex((row) => entryOf(row) === entryOf(document.activeElement));
  const next = at < 0 ? Math.min(step, 0) : at + step;
  rows.at(next % rows.length).focus();
}

/** What Enter in the search opens: the row the words name best, else
 *  the first one listed. */
function searchedRow() {
  const rows = pickerRows(open.element.querySelector(".tbmenu-list"));
  return rows.find(({ dataset }) => (dataset.agent || dataset.workspace) === open.bestMatch) || rows[0];
}

function onMenuKeydown(event) {
  if (event.key === "Tab") return cycleMenuTab(event);
  if (event.key === "Enter" && document.activeElement.matches(".tb-filter")) {
    event.preventDefault();
    searchedRow()?.click();
    return;
  }
  movePickerFocus(event);
}

function manageWorkspaces() {
  const project = localProject();
  closeMenu({ restoreFocus: true });
  if (project) go(projectWorkspacesRoute(project.deviceId, project.id));
}

const MENU_ACTIONS = [
  ["[data-manage-workspaces]", manageWorkspaces],
  ["[data-finished-fold]", () => { open.finishedOpen = !open.finishedOpen; paintMenu(); }],
  ["[data-create]", () => openCreate()],
  ["[data-start-agent]", openNewAgentForm],
  ["[data-agent]", chooseAgent],
  [NEW_AGENT, pickNewAgent],
  ["[data-workspace]", pickWorkspace],
];

function onMenuClick(event) {
  const { target } = event;
  if (target.closest("a") && !plainActivation(event)) return;
  if (target.closest("a")) event.preventDefault();
  const action = MENU_ACTIONS.find(([selector]) => target.closest(selector));
  action?.[1](target.closest(action[0]));
}

/** The menu's + presets its project. The global keyboard shortcut opens
 * target selection and retains that project for older-bridge fallback. */
function openCreate({ fromShortcut = false } = {}) {
  const project = fromShortcut ? scopedProject() : localProject();
  if (open) closeMenu({ restoreFocus: true });
  if (!project) return openUnscopedCreate({ fromShortcut });
  openCreateWorkspaceWizard({ projectId: project.id, deviceId: project.deviceId,
    projectName: nameOf(project), fixedProject: !fromShortcut, ...(fromShortcut ? { fromShortcut: true } : {}), navigate: go });
}

async function openUnscopedCreate({ fromShortcut }) {
  const run = toolbarRun;
  const targets = await readCreateWorkspaceTargets().catch(() => ({ support: {} }));
  if (!mounted || run !== toolbarRun) return;
  if (!Object.values(targets.support || {}).some(Boolean)) {
    if (!fromShortcut) notifyError("No project to create in.", "Add a project in Settings first.");
    return;
  }
  openCreateWorkspaceWizard({ projectId: undefined, deviceId: undefined, projectName: "", fixedProject: false,
    ...(fromShortcut ? { fromShortcut: true } : {}), navigate: go });
}

const globalCatalog = (includeFinished = false) => navigationCatalog(feed, {
  route: App.route, devices: App.devices, currentHash: currentHash(), taskUnread: watchedTasks?.taskUnread(), includeFinished,
});
const scopedGroup = () => globalCatalog(true).projects.find((group) => group.key === open?.projectKey);
const localProject = () => projectFor(open?.projectKey) || scopedGroup()?.destination.project;
const menuAgents = () => everyAgentRow(feed).filter((agent) => agent.projectKey === open.projectKey);

function updateScopedSearchLabel(group) {
  const filter = open.element.querySelector(".tb-filter");
  const label = agentSearchLabel(group);
  if (filter.getAttribute("aria-label") === label) return;
  filter.setAttribute("aria-label", label);
}

// ---- mounting ----------------------------------------------------------------

/** Mount once. Re-entrant: a reconnect calls this again and it just repaints. */
export function initToolbar() {
  if (mounted) {
    paint({ entering: true });
    return toolbarReady;
  }
  mounted = true;
  const run = ++toolbarRun;
  const creationReady = watchCreationTargets(run);
  environmentWatcher = followEnvironmentNavigation(() => App.devices, context => {
    if (!mounted || run !== toolbarRun) return;
    environmentNavigation = context;
    paint();
    search?.refresh();
  }, { subscribeDevices: onDevicesChanged });
  watchedTasks = followNavigationTaskUnread({ onChange: () => {
    if (!mounted || run !== toolbarRun) return;
    if (open) paintMenu();
    search?.refresh();
  } });
  document.addEventListener("keydown", onGlobalShortcut);
  visits = [];
  visitTracker = mountNavigationVisits({ onChange(value) {
    if (!mounted || run !== toolbarRun) return;
    visits = value;
    if (open) paintMenu();
    search?.refresh();
  } });
  void visitTracker.visit(App.route);
  scopedProjectKey = null;
  scopeReady = false;
  unsubscribeFeed = subscribeFeed((next) => {
    feed = next;
    watchedTasks.follow(globalCatalog().projects.map((group) => group.destination.project));
    shownFeed = filterByDevice(next, App.deviceFilter);
    // The menu is a view over the same records: a workspace made, renamed or
    // finished on another machine moves it on the delivery that carried it.
    loadStandingWorkspaces();
    paint();
    search?.refresh();
  });
  scopeRecord = watchUiState(SCOPE_ADDRESS, (saved) => {
    // An active gesture owns its scope; an older/cross-tab echo cannot steal it.
    if (open) return;
    scopedProjectKey = typeof saved?.projectKey === "string" ? saved.projectKey : null;
    paint();
  });
  toolbarReady = Promise.all([scopeRecord.ready, visitTracker.ready, creationReady, environmentWatcher.ready]).then(async () => {
    if (!mounted || run !== toolbarRun) return;
    scopeReady = true;
    const routeKey = routeProjectKey(App.route);
    if (routeKey) await rememberScope(routeKey);
    if (!mounted || run !== toolbarRun) return;
    paint({ entering: true });
    loadStandingWorkspaces();
    menuRecord = watchUiState(MENU_ADDRESS, applyMenuRecord);
    return menuRecord.ready;
  });
  return toolbarReady;
}

/** Repaint for the route the shell just entered — the one paint that re-scopes,
 *  because it is the one that follows a move. */
export function toolbarRouteChanged() {
  if (!mounted) return;
  closeWorkspaceActions();
  closeMenu();
  search?.close();
  void visitTracker?.visit(App.route);
  paint({ entering: true });
  loadStandingWorkspaces();
}

/** Teardown, for tests and for a gate that tears the session down. */
export function stopToolbar() {
  const settled = settleToolbarState();
  visitTracker = null;
  visits = [];
  stopNavigationTaskUnread();
  environmentWatcher?.dispose();
  environmentWatcher = null;
  environmentNavigation = {};
  stopCreationTargets?.();
  stopCreationTargets = null;
  creationTargets = {support:{}};
  document.removeEventListener("keydown", onGlobalShortcut);
  mounted = false;
  stopLockSupport?.();
  stopLockSupport = null;
  lockDeviceId = null;
  lockSupported = false;
  stopReviewSupport?.();
  stopReviewSupport = null;
  stopToolbarMeasurement?.();
  stopToolbarMeasurement = null;
  returnRead += 1;
  reviewDeviceId = null;
  reviewSupport = NO_REVIEW_SUPPORT;
  toolbarRun += 1;
  scopeRecord?.dispose({ flushPending: false });
  menuRecord?.dispose({ flushPending: false });
  scopeRecord = null;
  menuRecord = null;
  scopeReady = false;
  scopedProjectKey = null;
  unsubscribeFeed?.();
  unsubscribeFeed = null;
  workspacesByProject.clear();
  closeWorkspaceActions();
  closeMenu({ persist: false });
  search?.close();
  return settled;
}

const settleToolbarState = () => Promise.all([scopeRecord?.flush(), menuRecord?.flush(), visitTracker?.dispose()]);

function stopNavigationTaskUnread() {
  watchedTasks?.dispose();
  watchedTasks = null;
}
