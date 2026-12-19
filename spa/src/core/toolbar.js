// The view area's toolbar: where you are standing, how to go somewhere else,
// and what the work you are standing in is doing.
//
// Project ancestry stays tied to the active route. The workspace control
// and panel search open one picker. Search focuses inside the activating
// gesture, with persistence following the interaction.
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

import { $ } from "../dom.js";
import { esc } from "./text.js";
import { App, go } from "../app.js";
import { subscribeFeed } from "./taskFeed.js";
import { notifyError } from "./notify.js";
import { openCreateWorkspaceWizard } from "./createWorkspaceWizard.js";
import { readCreateWorkspaceTargets, followCreateWorkspaceTargets } from "./createWorkspaceTargets.js";
import { toolbarIdentity, toolbarDestinationModel, workspaceMenuModel } from "./toolbarModel.js";
import { projectNameOf } from "./inboxProjects.js";
import { filterByDevice } from "./deviceFilter.js";
import { deviceKey, routeProjectKey, routeWorkspaceKey } from "./deviceKey.js";
import { deviceView } from "./feedMerge.js";
import { uiAddress, watchUiState } from "./localUiState.js";
import { patchList } from "./patchList.js";
import { toolbarHtml, patchToolbarProjectIdentity } from "./toolbarRender.js";
import { navigationCatalog } from "./navigationModel.js";
import { globalNavigationPicker, reconcilePickerOrder } from "./navigationPickerModel.js";
import { globalPickerEntries } from "./navigationPickerRender.js";
import { pickerArrowTarget, pickerGridRows } from "./pickerGridFocus.js";
import { mountNavigationVisits } from "./navigationVisits.js";
import { followNavigationTaskUnread } from "./navigationTaskUnread.js";
import { setPanelOpen } from "./layoutController.js";
import { navigationSelectionTarget, projectReturnTarget } from "./navigationRoutes.js";
import { leaveProjectSettings } from "./projectSettingsHistory.js";
import { isProjectSettings } from "./projectSettingsRoute.js";
import { hashFromRoute, routeFromHash } from "./router.js";
import { mountMeasuredHeight } from "./measuredInset.js";
import { standsOnProjectCheckout } from "./workspaceModel.js";
import "../styles/shell.css";
import { workspaceLockState, paintWorkspaceLock } from "./workspaceLock.js";
import { watchWorkspaceLockSupport } from "./workspaceLockSupport.js";
import "../styles/workspace-lock.css";
import { fieldTraits } from "./fieldTraits.js";
import { subscribeCache } from "./localCache.js";
import { NO_REVIEW_SUPPORT, readReviewSupport, reviewSupportAddress } from "./taskReviewSupport.js";

import { followEnvironmentNavigation } from "./environmentNavigation.js";
import { environmentNavigationSupported, projectEnvironmentIdentity, projectIdentityText, rowIdentityBadgeHtml } from "./environmentIdentity.js";

import { closeWorkspaceActions, paintWorkspaceActions } from "./toolbarWorkspaceActions.js";
import { positionToolbarPopup, watchToolbarPopup } from "./toolbarPopup.js";
import { ICON_CHECK, ICON_CHEVRON_LEFT, ICON_PLUS, ICON_SEARCH } from "./icons.js";
import workspaceIcon from "lucide-static/icons/monitor.svg?raw";
import { patchElement } from "./domPatch.js";

const SCOPE_ADDRESS = uiAddress({ view: "toolbar", kind: "filter", sub: "project" });
const MENU_ADDRESS = uiAddress({ view: "toolbar", kind: "menu", sub: "jump" });
const WORKSPACE_SWITCHER = '[data-select="workspace"]';
const PANEL_SEARCH = "[data-inbox-jump]";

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
  const { environmentIdentity, workspaceLock, ...structure } = shown;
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
  deviceTag: projectDeviceTag(standing.projectKey),
  environmentIdentity: projectEnvironmentIdentity(projectFor(standing.projectKey), feed.projects, { ...environmentNavigation, devices: App.devices }),
  workspaceLock: standing.kind === "workspace" ? standingWorkspaceLock() : null,
});

function projectDeviceTag(key) {
  const group = toolbarDestinationModel(App.route, feed, { devices: App.devices }).groups
    .find((group) => group.projectKey === key);
  return group?.clash ? group.deviceName || group.deviceId : "";
}

const standingProject = () => ({ id: App.route.projectId, deviceId: App.route.deviceId });
const plainActivation = (event) => !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && event.button === 0;

function wireToolbar(host) {
  const control = host.querySelector(WORKSPACE_SWITCHER);
  if (control) wireWorkspaceSwitcher(control);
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

function wireWorkspaceSwitcher(control) {
  if (open?.select === "workspace") {
    open.trigger = control;
    control.setAttribute("aria-expanded", "true");
  }
  control.onclick = (event) => {
    event.stopPropagation();
    // A switcher on the page puts the floating panel away.
    setPanelOpen(false);
    togglePicker(control, "workspace");
  };
}

function visibleElement(element) {
  if (!element?.isConnected || element.closest("[hidden], [inert]")) return null;
  return element.checkVisibility?.({ visibilityProperty: true }) === false ? null : element;
}

const panelSearch = () => visibleElement($(PANEL_SEARCH));
const panelOpener = () => visibleElement($("#inbox-open"));
const pickerAnchor = () => visibleElement(open?.trigger) || $("#toolbar");

function togglePicker(trigger, select) {
  closeWorkspaceActions();
  if (trigger && open?.trigger === trigger) {
    closeMenu({ restoreFocus: true });
    return;
  }
  removeMenu(false);
  // Focus precedes IndexedDB and animation to summon the touch keyboard.
  openPicker(trigger, { select, focus: true });
  saveOpenMenu();
}

/** Panel search and Ctrl+K / Cmd+K open the global scope. The shortcut can
 * still open it directly when the panel's list is out of reach. */
export function openJumpFrom(anchor) {
  togglePicker(anchor, "project");
}

const globalShortcut = (event) => (event.ctrlKey || event.metaKey) && ["k", "n"].includes(event.key.toLowerCase())
  && !event.altKey && !event.isComposing && !event.defaultPrevented;

function onGlobalShortcut(event) {
  if (!globalShortcut(event)) return;
  const editable = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), .cm-editor, .monaco-editor, .xterm, .terminal, .term-screen, .console-pane, [data-terminal]';
  if (event.target.closest?.(editable) || document.activeElement?.closest(editable)) return;
  if (document.querySelector('[role="dialog"]:not([hidden]), dialog[open]')) return;
  dispatchGlobalShortcut(event);
}

function dispatchGlobalShortcut(event) {
  if (event.key.toLowerCase() === "n") {
    if (!supportsCreationShortcut()) return;
    event.preventDefault();
    openCreate({ fromShortcut: true });
    return;
  }
  event.preventDefault();
  openJumpFrom(panelSearch());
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
async function openProjectPage(project, { newEntry = false } = {}) {
  const standing = App.route;
  if (open) closeMenu({ restoreFocus: true });
  if (!project) return;
  const target = await projectReturnTarget(project, { route: standing, currentHash: currentHash() });
  if (App.route !== standing || target.current) return;
  if (newEntry) void navigateDestination(target.route, { kind: "project", key: deviceKey(project.deviceId, project.id) });
  else if (!isProjectSettings(standing) || !leaveProjectSettings()) go(target.route);
}

// ---- the menu each selector opens -------------------------------------------

function menuShell(select) {
  const element = document.createElement("div");
  element.className = "tbmenu tb-picker";
  element.setAttribute("role", "dialog");
  element.setAttribute("aria-modal", "true");
  element.setAttribute("aria-label", select === "workspace" ? "Switch workspace" : "Jump to project or workspace");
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

function openPicker(trigger, { select, list = PICKER_START_LIST[select], query = "", projectKey = localScopeKey(), focus = false }) {
  const element = menuShell(select);
  open = { element, trigger, select, list, query, projectKey, previousFocus: document.activeElement };
  open.dismiss = watchToolbarPopup(element, pickerAnchor,
    (restoreFocus) => closeMenu({ restoreFocus }), { trigger: () => open?.trigger });
  trigger?.setAttribute("aria-expanded", "true");
  paintMenuShell(list === "workspaces" ? scopedGroup() : null);
  if (focus) open.element.querySelector(".tb-filter").focus();
  paintMenu();
}

function applyMenuRecord(saved) {
  // The active gesture owns its dialog. A stale persistence echo cannot rescope it.
  if (open || !scopeReady || !saved?.open) return;
  const anchor = restoredMenuAnchor(saved.select);
  if (!anchor) return;
  const query = typeof saved.query === "string" ? saved.query : "";
  if (saved.select === "workspace") return restoreWorkspacePicker(anchor, saved, query);
  const list = Object.hasOwn(MENU_SHELLS, saved.list) ? saved.list : PICKER_START_LIST.project;
  const projectKey = typeof saved.projectKey === "string" ? saved.projectKey : localScopeKey();
  openPicker(anchor, { select: "project", list, query, projectKey });
}

function restoreWorkspacePicker(anchor, saved, query) {
  // Older navbar records could hold a global list or a browsed project.
  const projectKey = localScopeKey();
  const sameScope = saved.list === "workspaces" && saved.projectKey === projectKey;
  openPicker(anchor, { select: "workspace", query: sameScope ? query : "", projectKey });
}

function restoredMenuAnchor(select) {
  if (select === "project") return panelSearch();
  if (select === "workspace") return visibleElement($("#toolbar")?.querySelector(WORKSPACE_SWITCHER));
  return null;
}

function saveOpenMenu() {
  const { select, list, query, projectKey } = open;
  persistMenu({ open: true, select, list, query, ...(list === "workspaces" ? { projectKey } : {}) });
}

function showList(list, projectKey = localScopeKey()) {
  Object.assign(open, { list, projectKey, query: "", finishedOpen: false });
  paintMenuShell(list === "workspaces" ? scopedGroup() : null);
  open.element.querySelector(".tb-filter").focus({ preventScroll: true });
  paintMenu();
  saveOpenMenu();
}

function browseProject(button) {
  const group = globalCatalog().projects.find(({ destination }) => destination.key === button.dataset.navigationBrowseProject);
  if (group) showList("workspaces", group.key);
}

/// Whichever list the open menu is showing. Repainted in place as the query
/// changes and as the feed moves, so a menu left open does not go stale.
///
/// The frame is built once for the list it is showing, and only the rows are
/// reconciled — matched by the project or work item each one names. So the box
/// being typed into is never replaced, the caret in it never moves, and a feed
/// tick under an open menu redraws only the rows that actually changed.
function paintMenu() {
  if (!open) return;
  const group = open.list === "workspaces" ? scopedGroup() : null;
  paintMenuCreation(group);
  const signature = JSON.stringify([open.list, open.query, open.projectKey, open.finishedOpen]);
  const next = MENU_LISTS[open.list](group);
  const entries = open.query.trim() && signature === open.orderSignature ? reconcilePickerOrder(open.entries, next) : next;
  open.orderSignature = signature;
  open.entries = entries;
  reconcileMenuRows(entries);
  if (open.list === "workspaces") updateWorkspaceDetails(group);
  positionToolbarPopup(open.element, pickerAnchor());
}

const pickerRows = (list) => [...list.querySelectorAll('a[href], button[data-navigation-browse-project]')];

function reconcileMenuRows(entries) {
  const list = open.element.querySelector(".tbmenu-list");
  const scroll = list.scrollTop;
  const focused = document.activeElement;
  const key = list.contains(focused) ? focused.closest("[data-key]")?.dataset.key : null;
  const action = focused.tagName;
  patchList(list, entries, { keyOf: (entry) => entry.key, render: (entry) => entry.html });
  if (key && document.activeElement !== focused) {
    const replacement = pickerRows(list).find((row) => row.tagName === action && row.closest("[data-key]")?.dataset.key === key);
    (replacement || open.element.querySelector(".tb-filter")).focus({ preventScroll: true });
  }
  list.scrollTop = scroll;
}

function updateWorkspaceDetails(group) {
  open.element.querySelector("[data-manage-workspaces]").hidden = !group;
  updateScopedSearchLabel(group);
  const card = open.element.querySelector(".tb-scope");
  if (card) updateScopedIdentity(card, group);
}

function updateScopedIdentity(card, group) {
  const menu = open;
  const template = document.createElement("template");
  template.innerHTML = scopedIdentityHtml(group);
  const nextCard = template.content.firstElementChild;
  const currentLink = card.querySelector("[data-project-page]");
  const nextLink = nextCard.querySelector("[data-project-page]");
  if (currentLink && nextLink) nextLink.href = currentLink.getAttribute("href");
  patchElement(card, nextCard);
  const link = card.querySelector("[data-project-page]");
  if (!link) return;
  const route = App.route;
  void projectReturnTarget(group.destination.project, { route, currentHash: currentHash() }).then((target) => {
    if (open === menu && App.route === route && link.isConnected && menu.projectKey === group.key) link.href = target.hash;
  });
}

/** Build the search and rows frame. Inbox Jump switches its scope and footer
 *  in place so the focused search field survives browsing a project. */
function paintMenuShell(group) {
  const { element, list } = open;
  const template = document.createElement("template");
  template.innerHTML = MENU_SHELLS[list](group);
  element.dataset.list = list;
  const filter = element.querySelector(".tb-filter");
  if (filter) {
    replacePickerScope(element, template.content, filter);
    return;
  }
  element.append(template.content);
  element.onclick = onMenuClick;
  element.onkeydown = onMenuKeydown;
  element.querySelector(".tb-filter").oninput = (event) => {
    open.query = event.target.value;
    paintMenu();
    saveOpenMenu();
  };
}

function replacePickerScope(element, frame, filter) {
  element.querySelector(".tbmenu-scope")?.remove();
  const scope = frame.querySelector(".tbmenu-scope");
  if (scope) element.prepend(scope);
  const next = frame.querySelector(".tb-filter");
  filter.value = next.value;
  filter.placeholder = next.placeholder;
  filter.setAttribute("aria-label", next.getAttribute("aria-label"));
  element.querySelector(".tbmenu-list").replaceChildren();
  element.querySelector(".tbmenu-foot")?.remove();
  const footer = frame.querySelector(".tbmenu-foot");
  if (footer) element.append(footer);
}

// A greeting may change cached rendering support while a search is focused.
// Only the footer changes; the editor and its selection retain their nodes.
function paintMenuCreation(group) {
  if (open.list === "workspaces") {
    const label = open.element.querySelector('[data-create="workspace"] .mt');
    const text = group ? `New workspace in ${group.name}` : "New workspace…";
    if (label.textContent !== text) label.textContent = text;
    return;
  }
  let footer = open.element.querySelector(".tbmenu-foot");
  if (!Object.values(environmentNavigation.support || {}).some(Boolean)) { footer?.remove(); return; }
  if (footer) return;
  footer = document.createElement("div");
  footer.className = "tbmenu-foot";
  footer.innerHTML = createButton("global", "New workspace…");
  open.element.append(footer);
}

function pickWorkspace(element) {
  if (!element) return false;
  const selected = scopedGroup()?.workspaces.find((candidate) => candidate.key === element.dataset.workspace);
  const route = App.route;
  closeMenu({ restoreFocus: true });
  if (!selected) {
    notifyError("Workspace is no longer available.", "Use the project breadcrumb to return to the project.");
    return true;
  }
  void navigationSelectionTarget(selected, { route, currentHash: currentHash() }).then((target) => {
    if (App.route === route && !target.current) navigateDestination(target.route, selected);
  });
  return true;
}

function pickDestination(element) {
  if (!element) return false;
  const selected = globalCatalog().destinations.find((row) => row.key === element.dataset.destination && row.kind === element.dataset.destinationKind);
  const route = App.route;
  closeMenu({ restoreFocus: true });
  if (!selected) {
    notifyError("Destination is no longer available.", "Use the project breadcrumb to return to the project.");
    return true;
  }
  void navigationSelectionTarget(selected, { route, currentHash: currentHash() }).then((target) => {
    if (App.route === route && !target.current) navigateDestination(target.route, selected);
  });
  return true;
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

// A project link and its expand control share one visual row.
const pickerRowOf = (cell) => cell.closest(".tb-project-row") ?? cell;

function movePickerFocus(event) {
  const rows = pickerGridRows(pickerRows(open.element.querySelector(".tbmenu-list")), pickerRowOf);
  const move = pickerArrowTarget(rows, document.activeElement, event.key, open.arrowColumn);
  // Up and Down never move the search caret, even with no rows to reach.
  if (event.key === "ArrowDown" || event.key === "ArrowUp") event.preventDefault();
  if (!move) return;
  event.preventDefault();
  open.arrowColumn = move;
  move.target.focus();
}

function onMenuKeydown(event) {
  if (event.key === "Tab") return cycleMenuTab(event);
  if (event.key === "Enter" && document.activeElement.matches(".tb-filter")) {
    event.preventDefault();
    pickerRows(open.element.querySelector(".tbmenu-list"))[0]?.click();
    return;
  }
  movePickerFocus(event);
}

function manageWorkspaces() {
  const project = localProject();
  closeMenu({ restoreFocus: true });
  if (project) go({ name: "project", deviceId: project.deviceId, projectId: project.id, tab: "workspaces" }, { newEntry: true });
}

const MENU_ACTIONS = [
  ["[data-manage-workspaces]", manageWorkspaces],
  ["[data-projects]", () => showList("projects")],
  ["[data-project-page]", () => openProjectPage(localProject(), { newEntry: true })],
  ["[data-navigation-browse-project]", browseProject],
  ["[data-finished-fold]", () => { open.finishedOpen = !open.finishedOpen; paintMenu(); }],
  ['[data-create="global"]', () => openCreate({ global: true })],
  ["[data-create]", () => openCreate()],
];

function onMenuClick(event) {
  const { target } = event;
  if (target.closest("a") && !plainActivation(event)) return;
  if (target.closest("a")) event.preventDefault();
  const action = MENU_ACTIONS.find(([selector]) => target.closest(selector));
  if (action) return action[1](target.closest(action[0]));
  if (pickDestination(target.closest("[data-destination]"))) return;
  pickWorkspace(target.closest("[data-workspace]"));
}

/** The local footer presets its project. The global keyboard shortcut opens
 * target selection and retains that project for older-bridge fallback. */
function openCreate({ fromShortcut = false, global = false } = {}) {
  const project = fromShortcut ? scopedProject() : localProject();
  if (open) closeMenu({ restoreFocus: true });
  if (global) return openCreateWorkspaceWizard({ fixedProject: false, navigate: go });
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
const projectMenuEntries = () => globalPickerEntries(globalNavigationPicker(globalCatalog(), {
  ...environmentNavigation, devices: App.devices, route: App.route, query: open.query, visits,
}));

const scopedGroup = () => globalCatalog(true).projects.find((group) => group.key === open?.projectKey);
const localProject = () => projectFor(open?.projectKey) || scopedGroup()?.destination.project;

function workspaceMenuEntries(group) {
  const workspaces = group?.workspaces || [];
  const destinations = new Map(workspaces.map((row) => [row.key, row]));
  const rows = workspaceMenuModel({
    workspaces: workspaces.map((row) => row.workspace), projectKey: open.projectKey, workspaceKey: routeWorkspaceKey(App.route),
    query: open.query, visits, environmentsSupported: true,
  });
  if (!rows.length) return [noWorkspacesEntry(group)];
  const finished = rows.filter((row) => row.status === "finished" && !row.current);
  const active = rows.filter((row) => row.status !== "finished" || row.current);
  return [
    { key: "workspace-heading", html: '<div class="tb-group tb-workspace-heading"><strong>Workspaces</strong><span>Most recent first</span></div>' },
    ...active.map((row) => workspaceEntry(row, destinations.get(row.workspaceKey), "active")),
    ...finishedWorkspaceEntries(finished, destinations),
  ];
}

function noWorkspacesEntry(group) {
  const empty = open.query.trim() ? "No workspace by that name." : group?.roster.present ? "No workspaces in this project" : "No cached workspaces yet";
  return { key: "none", html: `<div class="tb-none dim">${empty}</div>` };
}

function finishedWorkspaceEntries(finished, destinations) {
  if (!finished.length) return [];
  const expanded = !!open.finishedOpen || !!open.query.trim();
  const heading = { key: "finished", groupKey: "finished", html: `<button class="mi tb-finished-fold" data-finished-fold type="button" aria-expanded="${expanded}">
    <span aria-hidden="true">${ICON_CHEVRON_LEFT}</span> Finished (${finished.length})</button>` };
  return [heading, ...(expanded ? finished.map((row) => workspaceEntry(row, destinations.get(row.workspaceKey), "finished")) : [])];
}

function workspaceEntry(workspace, destination, groupKey) {
  const current = workspace.current ? ' aria-current="page"' : "";
  const state = workspace.current ? `Current <span aria-hidden="true">${ICON_CHECK}</span>` : esc(destination.statusText);
  return { key: `workspace:${destination.key}`, groupKey,
    html: `<a class="mi tb-workspace-row${workspace.current ? " current" : ""}" data-workspace="${esc(destination.key)}"
      href="${esc(destination.hash)}" title="${esc(workspace.name)}"${current}>
      <span class="mi-line identity-line"><span class="tb-workspace-icon" aria-hidden="true">${workspaceIcon}</span><span class="mt">${esc(workspace.name)}</span></span>
      <span class="md">${state}</span></a>` };
}

const createButton = (target, label) => `<button class="mi" data-create="${target}" type="button"><span aria-hidden="true">${ICON_PLUS}</span><span class="mt">${esc(label)}</span></button>`;

function workspaceSearchLabel(group) {
  return `Search workspaces in ${group?.name || "this project"}`;
}

function updateScopedSearchLabel(group) {
  const filter = open.element.querySelector(".tb-filter");
  const label = workspaceSearchLabel(group);
  if (filter.placeholder === label) return;
  filter.placeholder = label;
  filter.setAttribute("aria-label", label);
}

function searchField(label) {
  return `<label class="tb-search"><span aria-hidden="true">${ICON_SEARCH}</span>
    <input class="tb-filter mini" type="text" placeholder="${esc(label)}" value="${esc(open.query)}"
      aria-label="${esc(label)}" ${fieldTraits("search", "go")} /></label>`;
}

function projectMenuShellHtml() {
  return `${searchField("Search projects or workspaces")}<div class="tbmenu-list"></div>`;
}

function scopedIdentityHtml(group) {
  if (!group) return '<div class="tb-scope" hidden><span></span></div>';
  const { destination, deviceName, clash } = group;
  const identity = projectEnvironmentIdentity(destination.project, feed.projects, { ...environmentNavigation, devices: App.devices });
  const name = identity ? projectIdentityText(identity) : destination.name;
  const label = clash ? `${name} · ${deviceName}` : name;
  const current = destination.current && App.route.name === "project";
  return `<div class="tb-scope"><span class="tb-scope-project" title="${esc(label)}">${rowIdentityBadgeHtml({ ...destination.project, name: destination.name }, "project")}
    <strong>${esc(label)}</strong></span><a data-project-page href="${esc(destination.hash)}"${current ? ' class="current" aria-current="page"' : ""}>Open project</a></div>`;
}

function workspaceMenuShellHtml(group) {
  const scope = open.select === "project" ? `<div class="tbmenu-scope">
    <div class="tbmenu-head"><button class="tb-scope-switch" data-projects type="button">
      <span aria-hidden="true">${ICON_CHEVRON_LEFT}</span>All projects</button></div>
    ${scopedIdentityHtml(group)}</div>` : "";
  return `${scope}${searchField(workspaceSearchLabel(group))}
    <div class="tbmenu-list"></div>
    <div class="tbmenu-foot">
      ${createButton("workspace", "New workspace…")}
      <button class="mi" data-manage-workspaces type="button">Manage</button>
    </div>`;
}

// The saved trigger names also identify each picker's initial scope.
const PICKER_START_LIST = {
  project: "projects",
  workspace: "workspaces",
};

/** Which rows each list of the jump menu offers, and the frame each sits in.
 *  A list is a kind, so it is a table rather than a chain. */
const MENU_LISTS = {
  projects: projectMenuEntries,
  workspaces: workspaceMenuEntries,
};

const MENU_SHELLS = {
  projects: projectMenuShellHtml,
  workspaces: workspaceMenuShellHtml,
};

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
  });
  watchedTasks = followNavigationTaskUnread({ onChange: () => { if (mounted && run === toolbarRun && open) paintMenu(); } });
  document.addEventListener("keydown", onGlobalShortcut);
  visits = [];
  visitTracker = mountNavigationVisits({ onChange(value) {
    if (!mounted || run !== toolbarRun) return;
    visits = value;
    if (open) paintMenu();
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
  return settled;
}

const settleToolbarState = () => Promise.all([scopeRecord?.flush(), menuRecord?.flush(), visitTracker?.dispose()]);

function stopNavigationTaskUnread() {
  watchedTasks?.dispose();
  watchedTasks = null;
}
