import { mountArchivedProjectView } from "../core/archivedProjectView.js";
import { projectIsArchived } from "../core/archivedProjectModel.js";
// The project's own surface: what the project holds, and who you talk to about
// it.
//
// Tasks, Changes, Files and Workspaces share the project's rail. Files mounts the same
// explorer as the workspace surface, over the source directories workspaces
// are cut from. Each face rewrites its URL without remounting the agent rail.
// The toolbar's + creates a workspace; Settings remains at the rail's foot.

import { $ } from "../dom.js";
import { App, go, markRoute } from "../app.js";
import { esc } from "../core/text.js";
import { collapseChatOverPage, shellSelection } from "../core/shell.js";
import { surfaceContext } from "../core/surfaceContext.js";
import { mountDeviceNotice, mountDeviceStrip } from "../core/deviceNotice.js";
import { mountProjectChanges } from "./projectChanges.js";
import { renderProjectSettings } from "./projectSettingsPage.js";
import { isProjectSettings } from "../core/projectSettingsRoute.js";
import { renderFilesTab } from "./files.js";
import { rememberProjectRailRoute } from "../core/projectRailState.js";
import { projectFilesRoots } from "../core/filesRoots.js";
import { projectLayoutCacheId } from "../core/directoryScope.js";
import { projectFilesRpc } from "../core/projectFilesRpc.js";
import { readProjectFilesSupport, PROJECT_FILES_SUPPORT_KIND } from "../core/projectFilesSupport.js";
import { mountProjectRail } from "../core/projectRail.js";
import {
  ALL_WORKSPACES,
  RECLAIMABLE_WORKSPACES,
  projectPageModel,
  workspaceListing,
} from "../core/projectPageModel.js";
import { refreshFeed, subscribeFeed } from "../core/taskFeed.js";
import { subscribeCache } from "../core/localCache.js";
import { askForWorkspaceSizes, projectNeedsWorkspaceSizes } from "../core/workspaceSizes.js";
import { readWorkspaceSizeSupport, WORKSPACE_SIZE_SUPPORT_KIND } from "../core/workspaceSizeSupport.js";
import { routeProjectKey } from "../core/deviceKey.js";
import { mountTasksPane } from "../core/trackerTasksPane.js";
import { pageHash, replacePage } from "../core/deviceDialogHistory.js";
import { carryChatPlace, hashFromRoute, routeHashAlreadyStands } from "../core/router.js";
import { workspaceDoneHtml } from "../core/inbox.js";
import { statusDotHtml } from "../core/inboxStatusDot.js";
import "../styles/tasks.css";
import "../styles/surfaces.css";

/** The project's faces, with Tasks as the default. */
const WORKSPACES_TAB = "workspaces";
const TASKS_TAB = "tasks";
const FILES_TAB = "files";
const CHANGES_TAB = "changes";
/// Tasks is the default, so a route that names no tab is on it (#46).
const tabOf = (route) => ([FILES_TAB, WORKSPACES_TAB, CHANGES_TAB].includes(route.tab) ? route.tab : TASKS_TAB);

/** Line two of a workspace row: what it is standing on, what its checkout is
 *  doing when that is not simply "ready", and what the work weighs. The same
 *  three facts the rail's rows carry, with the room this page has for them. A
 *  workspace in trouble gives the same answer for the last two, said once. */
const factsLine = (row) =>
  [...new Set([row.branch, row.status === "ready" ? "" : row.statusText, row.facts])].filter(Boolean).join(" · ");

const lifecycleHtml = (row) => row.lifecycle
  ? `<div class="inbox-facts project-lifecycle">${esc(row.lifecycle.text)}</div>` : "";

function workspaceActionError(row, ui) {
  const error = ui.workspaceErrors.get(row.workspaceKey);
  if (!error) return "";
  const attribute = error.action === "finish" ? "data-done-error" : "data-reclaim-error";
  return `<span class="warn" ${attribute} role="alert">${esc(error.message)}</span>`;
}

const RECLAIM_PENDING_LABEL = "Reclaiming…";

/** Reclaim, where nothing holds the workspace. It removes the workspace, whose
 *  work is already pushed and whose tasks are finished, so it asks nothing
 *  first: the bridge measures again and refuses if that stopped being true. */
const reclaimHtml = (row, ui) => {
  if (!row.locked && !row.lifecycle?.reclaimable) return "";
  const pending = ui.reclaiming.has(row.workspaceKey);
  const busy = pending || ui.finishingWorkspaces.has(row.key);
  const hint = row.locked ? ' title="Unlock the workspace to delete it"' : "";
  return `<button class="btn mini" type="button" data-workspace-reclaim="${esc(row.workspaceKey)}" aria-label="Reclaim workspace ${esc(row.name)}" data-pending-label="${RECLAIM_PENDING_LABEL}"${hint}${busy || row.locked ? " disabled" : ""}><span>${pending ? RECLAIM_PENDING_LABEL : "Reclaim"}</span></button>`;
};

/** What the workspace weighs, or the quiet placeholder for a size its machine
 *  is still to send (#273). */
const sizeHtml = (row) =>
  row.sizePending
    ? `<span class="project-size project-size-pending" title="Size not measured yet" aria-label="Size not measured yet">${esc(row.sizeText)}</span>`
    : `<span class="project-size">${esc(row.sizeText)}</span>`;

/** One workspace, in the rail's own row shape: a project page and the rail are
 *  two views of the same list, so they read as the same list. */
const rowHtml = (row, ui) => `<div class="srow inbox-entry project-row${row.muted ? " inbox-muted" : ""}" data-workspace="${esc(row.workspaceKey)}">
    <a class="inbox-body project-workspace-link" href="${esc(hashFromRoute(row.route))}">
      <div class="inbox-line inbox-name">${statusDotHtml({ running: row.working || row.state === "working", unread: row.unreadCount > 0 })}<span class="stitle">${esc(row.name)}</span></div>
      <div class="inbox-facts">${esc(factsLine(row))}</div>
      ${lifecycleHtml(row)}
      ${workspaceActionError(row, ui)}
    </a>
    ${sizeHtml(row)}
    <div class="project-workspace-actions">${workspaceDoneHtml(row, ui)}${reclaimHtml(row, ui)}</div>
  </div>`;

/** A project nobody has cut a workspace in yet. That is the first state of
 *  every project, not a broken one, so the page says what to do about it and
 *  points at the control that does it: the Workspaces picker in the bar. */
const emptyHtml = () => `<div class="empty project-empty">
    <h2>No workspaces yet</h2>
    <p>Create one from the Workspaces menu above: each is a separate checkout of the project sources.</p>
  </div>`;

/** One of the two filters (#167), as first stood up; `paintFilters` says
 *  which is chosen and how many can be reclaimed. */
const filterButtonHtml = (filter, label) =>
  `<button class="btn mini project-filter" type="button" data-workspace-filter="${filter}" aria-pressed="false">${esc(label)}</button>`;

const filtersHtml = () => `<div class="project-filters" role="group" aria-label="Which workspaces to show">
    ${filterButtonHtml(ALL_WORKSPACES, "All")}
    ${filterButtonHtml(RECLAIMABLE_WORKSPACES, "Reclaimable")}
  </div>`;

const listingHtml = (listing, ui) =>
  listing.empty
    ? `<p class="project-filter-empty">No workspace can be reclaimed right now.</p>`
    : `<div class="project-rows">${listing.rows.map((row) => rowHtml(row, ui)).join("")}</div>`;

/** The filters stay the nodes they were across repaints: a press or a feed
 *  move must not take the focused one away (review 1). Only what they say
 *  changes. The reclaimable one says how many there are, so the press is not a
 *  guess. */
function paintFilters(pane, listing) {
  for (const button of pane.querySelectorAll("[data-workspace-filter]")) {
    const active = button.dataset.workspaceFilter === listing.filter;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
    if (button.dataset.workspaceFilter === RECLAIMABLE_WORKSPACES) {
      button.textContent = `Reclaimable (${listing.reclaimableCount})`;
    }
  }
}

/** Restore focus to the same control when a cached workspace is repainted. */
function paintListing(host, listing, ui) {
  const focused = document.activeElement;
  const row = host.contains(focused) && focused.closest("[data-workspace]");
  const controls = ["[data-workspace-reclaim]", "[data-workspace-done]", ".project-workspace-link"];
  const control = controls.find(selector => focused.matches(selector));
  host.innerHTML = listingHtml(listing, ui);
  if (!row || !control) return;
  [...host.querySelectorAll("[data-workspace]")]
    .find((candidate) => candidate.dataset.workspace === row.dataset.workspace)
    ?.querySelector(control)?.focus({ preventScroll: true });
}

/** The Workspaces tab: the empty state, or the filters over the rows. */
function paintWorkspaces(pane, ui) {
  if (ui.page.empty) {
    pane.innerHTML = emptyHtml();
    return;
  }
  if (!pane.querySelector("[data-project-listing]")) {
    pane.innerHTML = `${filtersHtml()}<div data-project-listing></div>`;
  }
  const listing = workspaceListing(ui.page, ui.filter);
  paintFilters(pane, listing);
  paintListing(pane.querySelector("[data-project-listing]"), listing, ui);
}

function paint(state) {
  const pane = $("#project-pane");
  if (!pane) return;
  if (state.tab === TASKS_TAB) {
    state.tasks?.feedMoved();
    return;
  }
  if (state.tab === CHANGES_TAB) {
    paintChanges(state, pane);
    return;
  }
  if (state.tab === FILES_TAB) {
    paintFiles(state, pane);
    return;
  }
  const shown = JSON.stringify([state.page.rows, state.filter, [...state.reclaiming],
    [...state.finishingWorkspaces], [...state.workspaceErrors]]);
  if (pane.dataset.rows !== shown) {
    pane.dataset.rows = shown;
    paintWorkspaces(pane, state);
  }
}

/**
 * Open one project face.
 *
 * Each owns the body outright — the workspaces list paints into it and the
 * Tasks pane mounts into it — so the one leaving is torn down before the one
 * arriving is built. The URL is rewritten rather than navigated: the page is
 * the same page, and a navigation would remount the rail beside it.
 */
async function openTab(state, tab) {
  if (state.tab === tab || state.switching) return;
  state.switching = true;
  try {
    if (state.files && !await state.files.canLeave()) return;
    if (state.disposed) return;
    switchTab(state, tab);
  } finally {
    state.switching = false;
  }
}

const paneClass = (tab) => ({ files: "project-files-page", changes: "project-changes-container" }[tab] || "project-page");

function switchTab(state, tab) {
  disposeFiles(state);
  state.tasks?.dispose();
  state.tasks = null;
  keepChanges(state, tab);
  state.tab = tab;
  state.rail.paint(tab);
  const pane = $("#project-pane");
  pane.replaceChildren();
  pane.className = paneClass(tab);
  delete pane.dataset.rows;
  if (tab === TASKS_TAB) mountTasks(state, pane);
  else paint(state);
  updateWorkspaceSizeAsk(state);
  writeTabHash(state);
}

/** The hash this page is standing at, kept in step with the tab and the view
 *  without a navigation. A reload lands back on what is on screen. */
function writeTabHash(state) {
  // The tab is always named on the route; it is the URL that leaves the default
  // out (core/router.js `projectTabPath`).
  const route = carryChatPlace({ ...state.route, tab: state.tab, view: state.view }, App.route);
  if (state.tab === CHANGES_TAB) Object.assign(route, state.changesRoute);
  state.route = route;
  App.route = route;
  const hash = hashFromRoute(route);
  if (!routeHashAlreadyStands(pageHash(), hash)) replacePage(null, hash);
  void rememberProjectRailRoute(route);
}

/** The cached project's folders, always narrowed to the route's machine. */
function projectRecord(state) {
  return state.feed?.projects?.find((project) =>
    project.deviceId === state.context.deviceId && (project.project_id || project.id) === state.route.projectId) || null;
}

function disposeFiles(state) {
  if (App.routeLeaveGuard === state.files?.canLeave) App.routeLeaveGuard = null;
  state.files?.dispose();
  state.files = null;
  state.filesSignature = null;
}

function markFile(state, path, sourceId) {
  const same = state.route.file === path && (!state.route.sourceId || state.route.sourceId === sourceId);
  state.route = { ...state.route, tab: FILES_TAB, file: path, sourceId,
    line: same ? state.route.line : undefined };
  markRoute(state.route, { preserveHash: true });
  void rememberProjectRailRoute(state.route);
}

function paintFilesSupport(state, pane, roots, moved) {
  const note = pane.querySelector("[data-project-files-support]");
  if (!note) return;
  note.textContent = moved ? "A project folder moved. Copy or discard your edits before reopening Files." : "Update the bridge to browse additional project folders.";
  note.hidden = !moved && (state.projectSources || roots.length < 2);
}

/** A feed repaint keeps the explorer, including its editor and keyboard. A
 * changed source roster is picked up once it holds no unsaved file draft. */
function paintFiles(state, pane) {
  const project = projectRecord(state);
  const roots = projectFilesRoots(project, state.route.projectId);
  const signature = JSON.stringify(roots);
  if (!state.files) mountFiles(state, pane, project, roots);
  else if (signature !== state.filesSignature) {
    const next = safeFilesRoots(state, roots);
    state.files.updateRoots?.(next);
    state.filesRoots = next;
    state.filesSignature = JSON.stringify(next);
  }
  state.files.refreshReadOnly?.();
  paintFilesSupport(state, pane, roots, signature !== state.filesSignature);
}

// Reconcile add/remove/labels immediately. A moved folder with unsaved edits
// keeps its captured root so the editor cannot save into a replacement path.
function safeFilesRoots(state, roots) {
  if (!state.files.hasUnsavedChanges()) return roots;
  return roots.map((root) => {
    const held = state.filesRoots.find((candidate) => candidate.id === root.id);
    return held && held.cacheEntityId !== root.cacheEntityId ? held : root;
  });
}

function mountFiles(state, pane, project, roots) {
  pane.className = "project-files-page";
  pane.innerHTML = '<p class="dim project-files-support" data-project-files-support></p><div class="project-files-body"></div>';
  state.filesSignature = JSON.stringify(roots);
  state.filesRoots = roots;
  state.files = renderFilesTab(pane.querySelector(".project-files-body"), {
    roots,
    readOnly: () => projectIsArchived(projectRecord(state)),
    layoutEntityId: projectLayoutCacheId(state.route.projectId),
    callRpc: projectFilesRpc(state.context, roots[0]?.id, { project, currentProject: () => projectRecord(state) }),
    cacheScope: state.context.cacheScope,
    openAt: state.route.file ? { rootId: state.route.sourceId, path: state.route.file, line: state.route.line || null } : null,
    onFileOpen: (path, sourceId) => markFile(state, path, sourceId),
    viewingContext: App.viewingContext,
  });
  App.routeLeaveGuard = state.files.canLeave;
}

function keepChanges(state, tab) {
  state.changes?.setVisible(tab === CHANGES_TAB);
  // A detached host keeps source panes, drafts and scroll while another face
  // occupies the page; chat continues to belong to the shell.
  state.changesHost?.remove();
}

function markChanges(state, sourceId, commit) {
  state.changesRoute = { sourceId, commit: commit || undefined };
  if (state.tab === CHANGES_TAB) writeTabHash(state);
}

function openChangesFile(state, { sourceId, path, line }) {
  state.route = { ...state.route, sourceId, file: path, line: line || undefined };
  void openTab(state, FILES_TAB);
}

function paintChanges(state, pane) {
  pane.className = paneClass(CHANGES_TAB);
  if (!state.changesHost) {
    state.changesHost = document.createElement("div");
    state.changesHost.className = "project-changes-page";
    state.changes = mountProjectChanges(state.changesHost, {
      project: projectRecord(state), route: state.route, context: state.context,
      viewingContext: App.viewingContext, agentSelection: state.selection,
      onSourceSelection: (sourceId, commit) => markChanges(state, sourceId, commit),
      onCommitSelection: (commit) => markChanges(state, state.changesRoute.sourceId, commit),
      onOpenFile: (file) => openChangesFile(state, file),
    });
  }
  if (state.changesHost.parentElement !== pane) pane.replaceChildren(state.changesHost);
  state.changes.update(projectRecord(state));
  state.changes.setVisible(true);
}

function watchProjectFilesSupport(state) {
  const read = async () => {
    const support = await readProjectFilesSupport(state.context.deviceId);
    if (state.disposed || support === state.projectSources) return;
    state.projectSources = support;
    paint(state);
  };
  void read();
  return subscribeCache({ deviceId: state.context.deviceId }, (address) => {
    if (address?.kind === PROJECT_FILES_SUPPORT_KIND) void read();
  });
}

function mountTasks(state, pane) {
  state.tasks = mountTasksPane(pane, {
    projectId: state.route.projectId,
    projectName: state.page.name,
    deviceId: state.context.deviceId,
    projectKey: routeProjectKey(state.route),
    callRpc: state.archiveView.callRpc,
    catalog: () => state.context.modelCatalog(),
    refreshCatalog: () => state.context.refreshModelCatalog(),
    feed: () => state.feed,
    navigate: go,
    view: state.view,
    onViewChange: (view) => {
      state.view = view;
      writeTabHash(state);
    },
  });
}

/** Check the whole scoped roster after paint, including workspaces hidden by
 *  the selected filter. Leaving the tab ends any pending greeting wait. */
function updateWorkspaceSizeAsk(state) {
  const needsSizes = () => projectNeedsWorkspaceSizes(state.feed?.workspaces, routeProjectKey(state.route));
  if (state.tab !== WORKSPACES_TAB || !needsSizes()) {
    state.sizeAsk?.stop();
    state.sizeAsk = null;
    return;
  }
  state.sizeAsk ??= askForWorkspaceSizes(state.context.deviceId, state.context.rpc, state.route.projectId, needsSizes);
}

/** The page as the feed and the cached size support have it. */
function rebuildPage(state) {
  const page = projectPageModel(state.feed, state.route, { measuresSizes: state.measuresSizes });
  const rows = page.rows.filter(row => !state.finishedWorkspaces.has(row.workspaceKey));
  state.page = { ...page, rows, empty: !rows.length };
}

/** Whether a row with no size yet shows the placeholder is a fact a greeting
 *  writes to the cache; the rows repaint when it lands. */
function watchSizeSupport(state) {
  const read = async () => {
    const measuresSizes = await readWorkspaceSizeSupport(state.context.deviceId);
    if (state.disposed || measuresSizes === state.measuresSizes) return;
    state.measuresSizes = measuresSizes;
    rebuildPage(state);
    paint(state);
  };
  void read();
  return subscribeCache({ deviceId: state.context.deviceId }, (address) => {
    if (address?.kind === WORKSPACE_SIZE_SUPPORT_KIND) void read();
  });
}

function finishApplied(state, row, result) {
  if (result?.pending) return;
  state.finishedWorkspaces.add(row.workspaceKey);
  rebuildPage(state);
}

const DISPOSITIONS = Object.freeze({
  finish: {
    pending: state => state.finishingWorkspaces,
    key: row => row.key,
    allowed: row => row.canFinish && row.ready && !row.adopted && !row.locked,
    applied: finishApplied,
  },
  reclaim: {
    pending: state => state.reclaiming,
    key: row => row.workspaceKey,
    allowed: row => row.lifecycle?.reclaimable && !row.locked,
  },
});

const workspaceBusy = (state, row) => state.reclaiming.has(row.workspaceKey) || state.finishingWorkspaces.has(row.key);

/** Use the action's cached verdict and let the bridge recheck it on execution. */
async function settleWorkspace(state, row, action) {
  const disposition = DISPOSITIONS[action];
  if (!row || !disposition.allowed(row) || workspaceBusy(state, row)) return;
  const pending = disposition.pending(state);
  const key = disposition.key(row);
  pending.add(key);
  state.workspaceErrors.delete(row.workspaceKey);
  paint(state);
  try {
    const result = await state.archiveView.callRpc(`workspace.${action}`, { workspace_id: row.workspaceId });
    disposition.applied?.(state, row, result);
  } catch (error) {
    state.workspaceErrors.set(row.workspaceKey, { action, message: error?.message || String(error) });
  } finally {
    pending.delete(key);
    if (!state.disposed) paint(state);
  }
  await refreshFeed(state.context.deviceId);
}

/** Filters and workspace actions use their own controls. The rest of a row opens its workspace. */
function pressList(state, event) {
  const filter = event.target.closest("[data-workspace-filter]");
  if (filter) {
    state.filter = filter.dataset.workspaceFilter;
    paint(state);
    return;
  }
  const workspaceKey = event.target.closest("[data-workspace]")?.dataset.workspace;
  if (!workspaceKey) return;
  const row = state.page.rows.find(candidate => candidate.workspaceKey === workspaceKey);
  if (event.target.closest("[data-workspace-done]")) return void settleWorkspace(state, row, "finish");
  if (event.target.closest("[data-workspace-reclaim]")) return void settleWorkspace(state, row, "reclaim");
  if (!event.target.closest(".project-workspace-link") && row?.route) go(row.route);
}

export async function renderProject({ isCurrent } = {}) {
  const root = $("#root");
  const route = App.route;
  const current = isCurrent ?? (() => App.route === route);
  const context = surfaceContext(route);
  void rememberProjectRailRoute(route);
  // The surface paints what the records hold of this machine whether or not it
  // can answer. Only a machine nothing here has ever held has nothing to paint:
  // the notice names it, waits for it, and hands the link back when it lands.
  if (!context) {
    root.className = "surface";
    mountDeviceNotice(root, route.deviceId);
    return;
  }
  if (isProjectSettings(route)) return renderProjectSettings(root, route, context);
  const projectSources = await readProjectFilesSupport(context.deviceId);
  if (!current() || !context.active()) return;
  root.className = "surface";
  const state = {
    route, context, disposed: false, selection: shellSelection(),
    page: projectPageModel(null, route),
    tab: tabOf(route), view: route.view || "dashboard", feed: null, tasks: null, rail: null,
    reclaiming: new Set(), finishingWorkspaces: new Set(), finishedWorkspaces: new Set(), workspaceErrors: new Map(),
    filter: ALL_WORKSPACES,
    measuresSizes: false, sizeAsk: null, files: null, filesSignature: null, filesRoots: [], switching: false, projectSources,
    changes: null, changesHost: null, changesRoute: { sourceId: route.sourceId, commit: route.commit },
  };
  root.innerHTML = `<div id="tabbody" class="flush"><div id="project-pane" class="project-page"></div></div>`;
  const archiveView = mountArchivedProjectView(root, { deviceId: context.deviceId, projectId: route.projectId, callRpc: context.rpc });
  state.archiveView = archiveView;
  // The four tabs are the rail's faces. A press switches in place rather than
  // navigating, because a navigation would remount the agent rail beside the
  // page; the shell's route rule never sees it (#62), so where the chat lies
  // over the page the press puts it away itself.
  state.rail = mountProjectRail($("#dir-rail"), {
    route,
    context,
    navigate: go,
    onSelect: (tab) => {
      collapseChatOverPage();
      void openTab(state, tab);
    },
  });
  state.rail.paint(state.tab);
  $("#project-pane").onclick = (event) => pressList(state, event);
  const deviceStrip = mountDeviceStrip(root, context, { hasContent: () => !state.page.empty });
  const unsubscribe = subscribeFeed((feed) => {
    if (state.disposed) return;
    state.feed = feed;
    rebuildPage(state);
    state.changes?.update(projectRecord(state));
    paint(state);
    updateWorkspaceSizeAsk(state);
  });
  const unwatchSizeSupport = watchSizeSupport(state);
  const unwatchFilesSupport = watchProjectFilesSupport(state);
  if (state.tab === TASKS_TAB) mountTasks(state, $("#project-pane"));
  paint(state);
  App.viewDispose = () => {
    state.disposed = true;
    archiveView.dispose();
    unsubscribe();
    unwatchSizeSupport();
    unwatchFilesSupport();
    disposeFiles(state);
    state.changes?.dispose();
    state.sizeAsk?.stop();
    deviceStrip();
    state.tasks?.dispose();
    state.rail.dispose();
  };
}
