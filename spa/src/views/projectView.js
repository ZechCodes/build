import { mountArchivedProjectView } from "../core/archivedProjectView.js";
import { projectIsArchived } from "../core/archivedProjectModel.js";
// The project's own surface: what the project holds, and who you talk to about
// it.
//
// Tasks, Changes, Files and the project's own pages (#410) share its rail. Files mounts the same
// explorer as the workspace surface, over the source directories workspaces
// are cut from. Each face rewrites its URL without remounting the agent rail.
// Settings stands last among them and holds the project's workspaces
// (views/projectWorkspaces.js, #403).

import { $ } from "../dom.js";
import { App, go, markRoute } from "../app.js";
import { collapseChatOverPage, shellSelection } from "../core/shell.js";
import { surfaceContext } from "../core/surfaceContext.js";
import { mountDeviceNotice, mountDeviceStrip } from "../core/deviceNotice.js";
import { openCreateWorkspaceWizard } from "../core/createWorkspaceWizard.js";
import { mountProjectChanges } from "./projectChanges.js";
import { renderProjectSettings } from "./projectSettingsPage.js";
import { isProjectSettings } from "../core/projectSettingsRoute.js";
import { renderFilesTab } from "./files.js";
import { rememberProjectRailRoute } from "../core/projectRailState.js";
import { projectFilesRoots } from "../core/filesRoots.js";
import { projectLayoutCacheId } from "../core/directoryScope.js";
import { projectFilesRpc } from "../core/projectFilesRpc.js";
import { readProjectFilesSupport, PROJECT_FILES_SUPPORT_KIND } from "../core/projectFilesSupport.js";
import { mountProjectPage } from "../core/projectPages/face.js";
import { PAGE_TAB, placeOfTab, tabIdOf } from "../core/projectPages/route.js";
import { projectChoices } from "../core/inboxCreateModel.js";
import { mountProjectRail } from "../core/projectRail.js";
import { projectPageModel } from "../core/projectPageModel.js";
import { subscribeFeed } from "../core/taskFeed.js";
import { subscribeCache } from "../core/localCache.js";
import { routeProjectKey } from "../core/deviceKey.js";
import { mountTasksPane } from "../core/trackerTasksPane.js";
import { pageHash, replacePage } from "../core/deviceDialogHistory.js";
import { carryChatPlace, hashFromRoute, routeHashAlreadyStands } from "../core/router.js";
import "../styles/tasks.css";
import "../styles/surfaces.css";

/** The project's faces, with Tasks as the default. */
const TASKS_TAB = "tasks";
const FILES_TAB = "files";
const CHANGES_TAB = "changes";
/// Tasks is the default, so a route that names no tab is on it (#46).
const tabOf = (route) => ([FILES_TAB, CHANGES_TAB, PAGE_TAB].includes(route.tab) ? tabIdOf(route) : TASKS_TAB);
const isPageTab = (tab) => placeOfTab(tab).tab === PAGE_TAB;

function paint(state) {
  const pane = $("#project-pane");
  if (!pane) return;
  if (state.tab === TASKS_TAB) {
    state.tasks?.feedMoved();
    paintWorkspacePrompt(state, pane);
    return;
  }
  if (state.tab === CHANGES_TAB) {
    paintChanges(state, pane);
    return;
  }
  if (isPageTab(state.tab)) {
    paintPage(state, pane);
    return;
  }
  paintFiles(state, pane);
}

/**
 * Open one project face.
 *
 * Each owns the body outright, so the one leaving is torn down before the one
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

const paneClass = (tab) => ({ files: "project-files-page", changes: "project-changes-container", page: "project-page-container" }[placeOfTab(tab).tab] || "project-page");

/** A project's page follows its own records; a feed repaint leaves it be. */
function paintPage(state, pane) {
  if (state.projectPage) return state.projectPage.feedMoved();
  pane.className = paneClass(state.tab);
  const { projectId } = state.route;
  const { deviceId } = state.context;
  state.projectPage = mountProjectPage(pane, {
    place: { deviceId, projectId }, pageId: placeOfTab(state.tab).pageId, go,
    name: () => state.page.name,
    workspaces: () => state.page.workspaceListPresent ? state.feed.workspaces : undefined,
    feed: () => state.feed || {},
    project: () => projectChoices(state.feed?.projects, App.devices)
      .find((choice) => choice.deviceId === deviceId && choice.projectId === projectId),
  });
}

function disposePage(state) {
  state.projectPage?.dispose();
  state.projectPage = null;
}

function switchTab(state, tab) {
  disposeFiles(state);
  state.tasks?.dispose();
  state.tasks = null;
  disposePage(state);
  keepChanges(state, tab);
  state.tab = tab;
  state.rail.paint(tab);
  const pane = $("#project-pane");
  pane.replaceChildren();
  pane.className = paneClass(tab);
  if (tab === TASKS_TAB) mountTasks(state, pane);
  else paint(state);
  writeTabHash(state);
}

/** The hash this page is standing at, kept in step with the tab and the view
 *  without a navigation. A reload lands back on what is on screen. */
function writeTabHash(state) {
  // The tab is always named on the route; it is the URL that leaves the default
  // out (core/router.js `projectTabPath`).
  const route = carryChatPlace({ ...state.route, ...placeOfTab(state.tab), view: state.view }, App.route);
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
  pane.insertAdjacentHTML("afterbegin", `<section class="project-workspace-empty" aria-labelledby="project-workspace-empty-title" hidden>
    <div>
      <h2 id="project-workspace-empty-title">No workspaces yet</h2>
      <p>A workspace gives you and your agents a separate checkout of this project’s sources.</p>
    </div>
    <button class="btn" type="button" data-project-create>New workspace</button>
  </section>`);
  pane.querySelector("[data-project-create]").onclick = ({ currentTarget: opener }) => openCreateWorkspaceWizard({
    projectId: state.route.projectId, deviceId: state.context.deviceId, projectName: state.page.name,
    fixedProject: true, opener,
  });
  paintWorkspacePrompt(state, pane);
}

function paintWorkspacePrompt(state, pane) {
  const prompt = pane.querySelector(".project-workspace-empty");
  if (prompt) prompt.hidden = !(state.page.workspaceListPresent && state.page.empty && projectRecord(state));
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
    files: null, filesSignature: null, filesRoots: [], projectPage: null, switching: false, projectSources,
    changes: null, changesHost: null, changesRoute: { sourceId: route.sourceId, commit: route.commit },
  };
  root.innerHTML = `<div id="tabbody" class="flush"><div id="project-pane" class="project-page"></div></div>`;
  const archiveView = mountArchivedProjectView(root, { deviceId: context.deviceId, projectId: route.projectId, callRpc: context.rpc });
  state.archiveView = archiveView;
  // The tabs are the rail's faces. A press switches in place rather than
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
  const deviceStrip = mountDeviceStrip(root, context, { hasContent: () => !state.page.empty });
  const unsubscribe = subscribeFeed((feed) => {
    if (state.disposed) return;
    state.feed = feed;
    state.page = projectPageModel(feed, route);
    state.changes?.update(projectRecord(state));
    paint(state);
  });
  const unwatchFilesSupport = watchProjectFilesSupport(state);
  if (state.tab === TASKS_TAB) mountTasks(state, $("#project-pane"));
  paint(state);
  App.viewDispose = () => {
    state.disposed = true;
    archiveView.dispose();
    unsubscribe();
    unwatchFilesSupport();
    disposeFiles(state);
    disposePage(state);
    state.changes?.dispose();
    deviceStrip();
    state.tasks?.dispose();
    state.rail.dispose();
  };
}
