import { visibleProjectRows } from "./archivedProjectModel.js";
// The Inbox lists individual watched conversations. Projects keeps workspace
// controls, captures, and its own per-project activity and Recent ordering.
import { createConversationInbox } from "./conversationInbox.js";
import { followEnvironmentNavigation } from "./environmentNavigation.js";
import { projectEnvironmentIdentity } from "./environmentIdentity.js";
import { $, el } from "../dom.js";
import { App } from "../app.js";
import { onDevicesChanged } from "../devices.js";
import { refreshFeed, subscribeFeed } from "./taskFeed.js";
import { confirmAction } from "./confirm.js";
import {
  activeEntryKey,
  branchDeleteTooOld,
  branchDoneConfirm,
  byAnchor,
  captureEntries,
  dismissParamsOf,
  entryKeyOf,
  inboxEntries,
  inboxRowHtml,
  mergePendingRows,
  recentIsOpen,
  recentToggleHtml,
  workspaceEntryKey,
  PROJECT_AGENT, TRACKER_TASK,
} from "./inbox.js";
import { navigationUnreadEntries } from "./navigationUnread.js";
import { NO_TASK_UNREAD } from "./taskUnread.js";
import { patchList } from "./patchList.js";
import { BRANCH_DONE_OPTION, branchFinishFailureSummary, branchFinishParams, branchFinishNotice } from "./branchFinish.js";
import { readBranchDelete } from "./branchDeleteSupport.js";
import { projectOptimistic, reconcileOptimistic, subscribeOptimistic } from "./optimistic.js";
import { patchFeedRow, removeFeedRow } from "./cachedRows.js";
import { notifyError } from "./notify.js";
import { wrapTaskMutationCall } from "./taskMutationFence.js";
import { patchElement } from "./domPatch.js";
import { paneShown, setPanelOpen, subscribeLayout } from "./layoutController.js";
import { goFromInbox } from "./inboxShell.js";
import { routeProjectKey } from "./deviceKey.js";
import { indexRowsByEntity, markSeen, noteSelfAction } from "./inboxSeen.js";
import { contextFor, deviceContextIdentity, deviceFeedView, whenGreeted } from "./deviceContexts.js";
import { deviceSession } from "./deviceReconnect.js";
import { filterByDevice, onlyDeviceRows, rememberDeviceFilter } from "./deviceFilter.js";
import { openConversation, selectedConversationKey, selectedProjectsOrigin, subscribeConversation } from "./conversationHost.js";
import { CHAT_ROW, TASK_ROW } from "./inboxConversations.js";
import { conversationRoute } from "./router.js";
import { openJumpFrom } from "./toolbar.js";
import { awayRefusal, creationCall, paintOfflineRows, verbCall } from "./inboxDevices.js";
import { CAPTURE_CONTROLS, captureError, disposeCaptureRows, initCaptureRows, onCaptureInput, onCaptureKeydown,
  rememberCaptureDrafts, reroutePicker, restoreCaptureDrafts } from "./inboxCaptures.js";
import { projectRoute } from "./projectModel.js";
import { hideProject } from "./projectHide.js";
import {
  blockIsFolded,
  projectBlockHtml,
  projectHeadHtml,
  rowDeviceNames,
  workspaceProjectBlocks,
} from "./inboxProjects.js";
import { uiAddress, watchUiState } from "./localUiState.js";
import { openCreateWorkspaceWizard } from "./createWorkspaceWizard.js";
import { openInboxProject } from "./inboxCreateProject.js";
import { openNewRepo } from "../sheets/newRepo.js";
import { branchOptions, mergeCaptureRows } from "./compose.js";
import { pendingCaptureRows, subscribePendingCaptures } from "./composeView.js";
import "../styles/shell.css";
import { shellSelection } from "./shell.js";
import { messageOf } from "./text.js";
import { followWatchedTasks } from "./watchedTaskFollower.js";
import { captureTaskContentRead } from "./taskContentAuthority.js";
import { beginTaskWatchMutation, settleTaskWatchMutation } from "./taskWatchAuthority.js";
import { createInboxClock } from "./inboxClock.js";

let conversations = null;
let items = [];
let runs = [];
// The board's rows for lifecycle verbs in flight (board.list's `pending`): a
// checkout being cut is on the list while its git runs.
let pendingLifecycle = [];
let projects = [];
// The snapshot those arrays were taken from, kept whole for the one thing that
// is about a single machine: where a capture can be rerouted to.
let snapshot = null;
// The feed before the picker narrowed it. The Inbox takes it whole and filters
// by machine itself, so its counts cover what a filter hides.
let wholeFeed = {};
let workspaces = [];
let entries = [];
const scrollByView = new Map();
let view = "inbox"; // which face the rail is showing: "inbox" or "projects"
let openMenuKey = null;
// Whether each Recent is open, once the user has said — keyed by whose Recent
// it is: the inbox's, or one project block's. A scope nobody has spoken for
// keeps its partition closed until the user opens it.
const recentOpen = new Map();
// What the user has said of each block's fold (project key → folded). A block
// they have said nothing about folds as the face decides. Remembered on this
// device.
let folds = new Map();
let foldRecord = null;
let recentRecord = null;
let menuRecord = null;
// Where a press leaves an open row menu alone: its own action cluster.
const MENU_ZONES = ".inbox-actions";
const onOutsideMenu = (event) => {
  if (!event.target.closest(MENU_ZONES)) closeMenu();
};
// Where focus goes once the menu is painted: onto the first item of one that
// has just opened, or back onto the ⋯ of one the keyboard has just shut.
// `{ key, into }`, kept until the paint that carries it lands — a menu opens
// and shuts through its UI record, so the paint comes after the press.
let menuFocus = null;
const syncMenuDismissal = () => {
  document.removeEventListener("pointerdown", onOutsideMenu);
  if (openMenuKey !== null) document.addEventListener("pointerdown", onOutsideMenu);
};
const foldAddress = uiAddress({ view: "inbox", kind: "fold", sub: "projects" });
const recentAddress = uiAddress({ view: "inbox", kind: "fold", sub: "recent" });
const menuAddress = uiAddress({ view: "inbox", kind: "menu", sub: "entry" });
const writeFolds = () => foldRecord?.write({ entries: [...folds] });
// Each block as last painted, by project key: what it is called, which is
// what the create it offers is titled with, and the bare
// project id every RPC still wants.
let blocksPainted = new Map();
const errors = new Map(); // row key → the message its row is showing
const workspacesBeingFinished = new Set();
// The watched tasks, followed through the cache
// while the rail is mounted.
let watchedTasks = null;
const renderedInboxRow = (entry, ui) => entry.kind === TRACKER_TASK && watchedTasks
  ? watchedTasks.renderEntry(entry, () => inboxRowHtml(entry, ui)) : inboxRowHtml(entry, ui);
let clock = null;
let environmentNavigation = {};
let environmentWatcher = null;
// Tasks the user stopped watching from their row, by row key: its exact owner
// and a null stamp while in flight, then the time the bridge stamped it. A list the sync
// layer asked for before the unwatch landed still says watched and writes
// that over the row's optimistic move, so the row stays away until the cached
// list has moved past the unwatch — a watch made after it brings it back.
const unwatched = new Map();
const everyWatchedTaskRow = options => (watchedTasks?.entries(options) || []).filter((entry) => !heldAway(entry));
// Tasks are followed on every machine; the Projects face lists the picker's.
const watchedTaskRows = options => onlyDeviceRows(everyWatchedTaskRow(options), App.deviceFilter);

function heldAway(entry) {
  if (!unwatched.has(entry.key)) return false;
  const { stampMs } = unwatched.get(entry.key);
  if (stampMs == null || entry.updatedMs == null || entry.updatedMs <= stampMs) return true;
  unwatched.delete(entry.key);
  return false;
}


/** DOM moves can blur a focused control. Keep keyboard focus and
 * input selection while cached activity reorders rows and whole blocks. */
function preserveRowFocus(list) {
  const focused = document.activeElement;
  const retained = focused?.closest(".inbox-project")
    || focused?.matches("input, .reroute-branch [data-reroute-kind='branch'], .inbox-project-agent[data-project-conversation]");
  if (!list.contains(focused) || !retained) return () => {};
  const { selectionStart, selectionEnd, selectionDirection } = focused;
  return () => {
    if (!focused.isConnected) return;
    if (document.activeElement !== focused) focused.focus({ preventScroll: true });
    if (typeof selectionStart === "number") focused.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
  };
}

/** Finish editing before an active capture folds away. A field the reader
 * opened inside Recent stays there; only its existing partition is held. */
function focusedActiveCapture(list) {
  const editor = document.activeElement?.closest(".reroute-branch");
  if (!editor || !list.contains(editor) || editor.closest(".inbox-recent")) return null;
  return editor.closest(".capture-entry")?.dataset.key || null;
}

function onCaptureBlur(event) {
  const editor = event.target.closest(".reroute-branch");
  // Native focusout checkpoints can run before the receiving button becomes
  // active. Keep an input-to-Dispatch transfer inside this editor intact.
  if (!editor || editor.contains(event.relatedTarget)) return;
  // Keyed moves may briefly blur before preserveRowFocus restores the field.
  queueMicrotask(() => {
    if (mounted && !editor.contains(document.activeElement)) draw();
  });
}

/** Workspace and project rows on the Projects face. */
function workRows(rows) {
  const taskUnread = watchedTasks?.taskUnread() || NO_TASK_UNREAD;
  const entries = navigationUnreadEntries({ projects, workspaces, items: rows, runs, taskUnread });
  return [...entries, ...pendingOperationEntries(entries)].sort(byAnchor);
}

const operationMatchesEntry = (operation, entry) => operation.deviceId === entry.deviceId
  && operation.projectKey === entry.projectKey
  && [entry.entityId, entry.workspaceId].filter(Boolean).some((id) => id === operation.entity_id || id === operation.checkout_id);

/** A real lifecycle verb has a row even before its workspace exists. These
 * placeholders carry no agent roster or unread authority. Standing workspace
 * and project rows already show their matched operation, so remain one row. */
function pendingOperationEntries(entries) {
  const pending = pendingLifecycle.filter((operation) => !entries.some((entry) => operationMatchesEntry(operation, entry)));
  return inboxEntries({ items: mergePendingRows([], pending) }).entries.map(scopedPendingEntry);
}

// Only appended operation placeholders need this key: checkout path hashes can
// coincide across paired devices. Their entity and eventual route stay intact.
const scopedPendingEntry = (entry) => ({ ...entry,
  key: `pending:${JSON.stringify([entry.deviceId, entry.projectKey || entry.projectId, entry.entityId])}`,
});

/** The one name a row has, which is what the reconciler matches rows by. */
const keyOf = (entry) => entry.key;

export const INBOX_SCOPE = "inbox";

// The read cursor has its own module (core/inboxSeen.js); its callers still
// find it here.
export { markSeen, noteSelfAction };

// The captures this client is holding or watching stand beside the daemon's
// own rows; the daemon's copy wins wherever both name the same capture. They
// are narrowed by the picker on the way in — the snapshot's own rows were
// narrowed as it arrived, and a row is a row whoever is holding it.
const mergedItems = () =>
  mergeCaptureRows(mergePendingRows(items, pendingLifecycle), onlyDeviceRows(pendingCaptureRows(), App.deviceFilter));

/** Show one of the rail's two faces. The shell calls this with what the user
 *  chose (and remembered); the list repaints as that face. */
export function setInboxView(next) {
  if (next === view) return;
  view = next;
  openMenuKey = null;
  if (menuRecord) void menuRecord.write({ key: null });
  draw();
}

/** Projects groups these rows by project after sorting by activity streak. */
function railRows() {
  const rows = projectOptimistic(INBOX_SCOPE, mergedItems(), { keyOf: entryKeyOf });
  return visibleProjectRows([...captureEntries(rows, projects), ...watchedTaskRows(), ...workRows(rows)], projects).sort(byAnchor);
}

/** What the Inbox groups: every machine's rows. It narrows them itself. */
const inboxFeed = () => ({
  projects: wholeFeed.projects || [], workspaces: wholeFeed.workspaces || [], items: wholeFeed.items || [],
  runs: wholeFeed.runs || [], tasks: everyWatchedTaskRow({ includeFinished: true }),
});

function draw() {
  watchedTasks?.follow(wholeFeed.projects || []);
  const list = $("#inbox-list");
  if (!list || !conversations) return;
  const switched = list.dataset.view !== view;
  if (switched) resetListFace(list);
  const now = Date.now();
  let painted = [];
  const paintProjects = view === "projects" ? (projectKey) => {
    painted = railRows().filter((row) => matchesProject(row, projectKey));
    return paintProjectList(list, painted, projectKey);
  } : null;
  const deadline = conversations.update({
    list, visible: view === "inbox", route: App.route, selectedAgentId: shellSelection().get(), devices: App.devices, now,
    activeKey: selectedConversationKey(), deviceFilter: App.deviceFilter || null, feed: inboxFeed(),
    paintProjects, workspace: offersNewWorkspace(),
  });
  clock?.update(painted, now, deadline);
  if (switched) restoreListScroll(list);
}

const restoreListScroll = (list) => { scrollerOf(list).scrollTop = scrollByView.get(view) || 0; };
const scrollerOf = (list) => list.querySelector(":scope > .inbox-scroll") || list;
const matchesProject = (row, projectKey) => !projectKey || row.projectKey === projectKey;

function resetListFace(list) {
  scrollByView.set(list.dataset.view, scrollerOf(list).scrollTop);
  rememberCaptureDrafts(list);
  list.dataset.view = view;
  list.replaceChildren();
  list.onclick = null;
  list.oninput = null;
  list.onkeydown = null;
  list.removeEventListener("focusout", onCaptureBlur);
  entries = [];
}

function paintProjectList(list, painted, projectKey) {
  rememberCaptureDrafts(list);
  const restoreFocus = preserveRowFocus(list);
  const shown = withDeviceNames(painted);
  const offlineDeviceIds = new Set(App.devices.filter((device) => device.id && device.status === "offline").map((device) => device.id));
  list.onclick = onListClick;
  list.oninput = onCaptureInput;
  list.addEventListener("focusout", onCaptureBlur);
  list.onkeydown = onListKeydown;
  const scroll = list.scrollTop;
  const heldActiveKey = focusedActiveCapture(list);
  const shownProjects = projects.filter((project) => matchesProject(project, projectKey));
  const count = drawProjects(list, shown, heldActiveKey, offlineDeviceIds, shownProjects);
  list.scrollTop = scroll;
  paintErrors(list);
  paintOfflineRows(list, entryOf, offlineDeviceIds);
  restoreCaptureDrafts(list);
  restoreFocus();
  placeMenuFocus(list);
  return count;
}

/** Which machine each row is to say it is on: only where two machines use the
 *  same project name, decided once for the whole list so the row painters print
 *  what they are given. A rail showing one machine's work names no machine at
 *  all, which is every account with one device and every filtered rail. */
function withDeviceNames(rows) {
  const names = rowDeviceNames({ items: rows, projects, devices: App.devices });
  const named = new Map(projects.map(project => [project.projectKey, project]));
  return rows.map((row) => ({ ...row, deviceName: names.get(row.projectKey) || null,
    environmentIdentity: projectEnvironmentIdentity(named.get(row.projectKey), projects, { ...environmentNavigation, devices: App.devices }),
  }));
}

/** What every row is painted with. `showProject` is whether a row names its
 *  own project — under a project block it has already been told. */
function rowUi(showProject) {
  const picker = reroutePicker();
  // A reroute goes to the machine holding the capture, so the destinations it
  // offers are that machine's — its projects, and the branches they have.
  const destinations = deviceFeedView(snapshot, entryOf(picker.rerouteKey)?.deviceId);
  const activeKey = activeEntryKey(App.route, entries);
  return {
    activeKey,
    projectsOrigin: selectedProjectsOrigin(),
    openMenuKey,
    projects: destinations.projects,
    ...picker,
    // The branches that project already has, off the same feed rows the
    // compose panel offers: one source for "which branches are there".
    rerouteBranches: branchOptions(destinations.items, picker.rerouteBranchProject, destinations.runs),
    showProject,
    folded: new Set(),
    // The block holding the branch or task the route stands on. A capture's
    // route names no project; the row it stands on does.
    activeProjectId: selectedProjectsOrigin()?.projectKey || activeProjectKey(activeKey),
    finishingWorkspaces: workspacesBeingFinished,
  };
}

/** The block the route stands in, named the way every block is named: the row
 *  the route opens says so, and a route that matches no row still names its own
 *  machine and project (core/deviceKey.js). */
function activeProjectKey(activeKey) {
  const standing = entries.find((entry) => entry.key === activeKey);
  if (standing) return standing.projectKey || null;
  return routeProjectKey(App.route);
}

/** The projects face: any workspaces whose project nothing lists, then one
 *  block per project — every machine's, each head naming its machine where two
 *  machines use that project name. */
function drawProjects(list, shown, heldActiveKey, offlineDeviceIds, projects) {
  const { unsorted, blocks } = workspaceProjectBlocks(
    shown, projects, App.devices, offlineDeviceIds, Date.now(), watchedTasks?.runningProjectKeys(),
    heldActiveKey, environmentNavigation, selectedProjectsOrigin(),
  );
  entries = [...unsorted, ...blocks.flatMap((block) => [...block.entries, ...block.recent])];
  blocksPainted = new Map(blocks.map((block) => [block.projectKey, block]));
  const folded = new Set(blocks.filter((block) => blockIsFolded(block, folds)).map((block) => block.projectKey));
  const ui = { ...rowUi(false), folded };
  const frame = projectsFrame(list);
  patchList(frame.unsorted, unsorted, { keyOf, render: (entry) => renderedInboxRow(entry, ui) });
  paintBlocks(frame.blocks, blocks, ui);
  return blocks.length;
}

/** The projects face's frame, built once: the loose rows' container and the
 *  project blocks'. Projects have no top-level Recent. */
function projectsFrame(list) {
  let unsorted = list.querySelector(":scope > .inbox-unsorted");
  if (!unsorted) {
    unsorted = el('<div class="inbox-unsorted"></div>');
    list.append(unsorted, el('<div class="inbox-projects"></div>'));
  }
  return { unsorted, blocks: list.querySelector(":scope > .inbox-projects") };
}

/** The blocks, reconciled by project: a block that is still there keeps its
 *  element — and so its rows keep theirs, since each block's rows are its own
 *  keyed list — and only its head is patched. Blocks are placed back to front,
 *  each in front of the one that follows it, so a project that moved costs
 *  one move and the rest stay put. */
function paintBlocks(host, blocks, ui) {
  const wanted = new Set(blocks.map((block) => block.key));
  const standing = new Map();
  for (const child of [...host.children]) {
    if (wanted.has(child.dataset.key)) standing.set(child.dataset.key, child);
    else child.remove();
  }
  let anchor = null;
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index];
    let element = standing.get(block.key);
    if (!element) {
      element = el(projectBlockHtml(block, ui));
      host.insertBefore(element, anchor);
    } else {
      element.classList.toggle("inbox-folded", ui.folded.has(block.projectKey));
      element.classList.toggle("active", ui.activeProjectId === block.projectKey);
      element.classList.toggle("inbox-offline", block.offline);
      patchElement(element.querySelector(":scope > .inbox-project-head"), el(projectHeadHtml(block, ui)));
      if (element.nextSibling !== anchor) host.insertBefore(element, anchor);
    }
    const rows = element.querySelector(":scope > .inbox-project-rows");
    patchList(rows, block.entries, { keyOf, render: (entry) => renderedInboxRow(entry, ui) });
    paintRecent(element, block.recent, ui, block.projectKey);
    anchor = element;
  }
}

/** Recent: the disclosure at the end of a list, and behind it the rows that
 *  have gone quiet. It is its own container, so the quiet rows are its keyed
 *  children and each list reconciles only its own. `scope` names whose Recent
 *  it is, which is what the user's open-or-shut is remembered under. */
function paintRecent(host, recent, ui, scope) {
  if (!recent.length) {
    host.querySelector(":scope > .inbox-recent")?.remove();
    return;
  }
  let section = host.querySelector(":scope > .inbox-recent");
  if (!section) {
    section = document.createElement("div");
    section.className = "inbox-recent";
    section.append(el(recentToggleHtml(recent, false, scope)));
  }
  // Recent follows the list proper. A row that arrives while nothing was keyed
  // above it lands after the section, so the section is put back at the end
  // whenever a paint has left something below it.
  if (host.lastElementChild !== section) host.appendChild(section);
  const open = recentIsOpen(recentOpen.get(scope));
  patchElement(section.querySelector("[data-recent-toggle]"), el(recentToggleHtml(recent, open, scope)));
  // Inbox Recent keeps the project/name/activity shape. Grouped Recent keeps
  // compact workspaces and separate title/reason lines for watched tasks.
  patchList(section, open ? recent : [], { keyOf, render: (entry) => renderedInboxRow(entry, { ...ui, quiet: true }) });
}

/** A row key is whatever the daemon minted (a worktree's is derived from a
 *  path), so rows are matched by reading their key back, never by building a
 *  selector out of it. */
function paintErrors(list) {
  list.querySelectorAll(".inbox-entry").forEach((row) => {
    const message = errors.get(row.dataset.key) || captureError(row.dataset.capture);
    const slot = message && row.querySelector("[data-done-error], [data-capture-error]");
    if (!slot) return;
    slot.textContent = message;
    slot.hidden = false;
  });
}

/** The two things the wiring keeps of what it last painted, looked up the same
 *  way: a row by its key, and a block by its project key. Nothing is ever found
 *  by a selector built out of an id the daemon minted. */
function entryOf(key, control) {
  const projectKey = control?.closest(".inbox-project")?.dataset.project;
  return entries.find((entry) => entry.key === key && (!projectKey || entry.projectKey === projectKey)) || null;
}
const blockOf = (projectKey) => blocksPainted.get(projectKey) || null;

function closeMenu() {
  if (openMenuKey === null) return;
  if (menuRecord) void menuRecord.write({ key: null });
  else {
    openMenuKey = null;
    syncMenuDismissal();
    draw();
  }
}

/** One control per attribute a row paints, in the order a press is read in:
 *  the innermost control wins. Each is handed the element that was pressed. */
const ROW_CONTROLS = [
  ["data-workspace-done", (control) => finishWorkspace(entryOf(control.dataset.workspaceDone))],
  ["data-done", (control) => finishRow(control.dataset.done)],
  ["data-mute", (control) => toggleMute(entryOf(control.dataset.mute))],
  ["data-unwatch", (control) => unwatchTask(entryOf(control.dataset.unwatch))],
  ["data-dismiss", (control) => dismissEntry(entryOf(control.dataset.dismiss))],
  ["data-menu", (control) => openMenu(control.dataset.menu)],
  // Recent is one disclosure, and pressing it is the user saying so — from then
  // on the section stays as they left it, whatever the list above it does.
  ["data-recent-toggle", (control) => toggleRecent(control)],
];

/** Done is the one row verb that comes off the menu, so the menu shuts with it. */
function finishRow(key) {
  closeMenu();
  finishEntry(entryOf(key));
}

function toggleRecent(control) {
  recentOpen.set(control.dataset.recentToggle, control.getAttribute("aria-expanded") !== "true");
  if (recentRecord) void recentRecord.write({ entries: [...recentOpen] });
  else draw();
}

/** The press answered off a table of controls: true when it was one of them. */
function pressed(controls, target) {
  for (const [attribute, act] of controls) {
    const control = target.closest(`[${attribute}]`);
    if (control) {
      act(control);
      return true;
    }
  }
  return false;
}

/** One control per attribute the head paints, in the order a press is read in:
 *  the innermost control wins, so the fold and the + are asked for before the
 *  name they sit beside. Each is handed the element that was pressed. */
const BLOCK_CONTROLS = [
  ["data-project-fold", (control) => toggleFold(control.dataset.projectFold)],
  ["data-project-chat", (control) => chatInBlock(control)],
  ["data-project-create", (control) => createInBlock(control.dataset.projectCreate)],
  ["data-project-hide", (control) => hideBlock(control.dataset.projectHide)],
  ["data-new-project", () => openNewProject()],
];

/** Every control the list holds, innermost first: a row's own verbs, then what
 *  a capture row can do to its route, then a block's head. */
const LIST_CONTROLS = [...ROW_CONTROLS, ...CAPTURE_CONTROLS, ...BLOCK_CONTROLS];

/// Every control in the list, answered in one place.
///
/// A row's element survives the paints, but a control inside it does not have
/// to — Done appears the moment the work can be finished — so nothing is wired
/// to a row or to a button. The list itself listens, and reads off the DOM which
/// row was spoken for.
function onListClick(event) {
  const { target } = event;
  if (target.closest("a") || pressed(LIST_CONTROLS, target)) return;
  // The row's own controls answer for themselves; everything else on it opens.
  const row = target.closest(".inbox-entry");
  if (row && !target.closest(".inbox-actions")) openEntry(entryOf(row.dataset.key, row), row);
}

/** The row's menu, one step behind the row: it opens, and the next press
 *  anywhere outside it shuts it again. Opening puts focus on its first item,
 *  where the keyboard walks it from. */
function openMenu(key) {
  const next = openMenuKey === key ? null : key;
  menuFocus = next === null ? null : { key: next, into: true };
  if (menuRecord) void menuRecord.write({ key: next });
  else {
    openMenuKey = next;
    syncMenuDismissal();
    draw();
  }
}

/** The ⋯ a row menu is opened by, and the menu beside it in the actions. */
const moreButtonOf = (list, key) => [...list.querySelectorAll("[data-menu]")].find((button) => button.dataset.menu === key);
const menuOf = (more) => more?.closest(".inbox-actions")?.querySelector(".inbox-menu") || null;
const menuItems = (menu) => [...menu.querySelectorAll(".mi")];

/** Once the paint carrying the menu's new state has landed, focus goes where
 *  `menuFocus` said: into the open menu, or back onto its ⋯. */
function placeMenuFocus(list) {
  if (!menuFocus || menuFocus.into !== (openMenuKey === menuFocus.key)) return;
  const more = moreButtonOf(list, menuFocus.key);
  const target = menuFocus.into ? menuOf(more)?.querySelector(".mi") : more;
  menuFocus = null;
  target?.focus({ preventScroll: true });
}

/** Shut the open menu from the keyboard, with focus back on its ⋯. */
function shutMenuToOpener() {
  menuFocus = { key: openMenuKey, into: false };
  closeMenu();
}

/** Move focus to the item `step` along from the focused one, wrapping; `step`
 *  null is Home, and -Infinity End. */
function walkMenu(menu, step) {
  const items = menuItems(menu);
  if (!items.length) return;
  const at = items.indexOf(document.activeElement);
  const next = step === null ? 0 : step === -Infinity ? items.length - 1 : at + step;
  items[((next % items.length) + items.length) % items.length].focus({ preventScroll: true });
}

/** The keys an open rail menu answers, from inside it: the arrows walk its
 *  items and wrap, Home and End jump, Escape shuts it with focus back on its
 *  ⋯, and Tab shuts it as focus leaves. Enter and Space are the focused item's
 *  own, since each is a button. */
const MENU_KEYS = {
  ArrowDown: (menu) => walkMenu(menu, 1),
  ArrowUp: (menu) => walkMenu(menu, -1),
  Home: (menu) => walkMenu(menu, null),
  End: (menu) => walkMenu(menu, -Infinity),
  Escape: () => shutMenuToOpener(),
};

/** A key pressed in an open menu, or Escape on the ⋯ of one: true when the
 *  menu answered it. */
function menuKey(event) {
  if (openMenuKey === null) return false;
  const menu = event.target.closest(".inbox-menu");
  if (!menu) {
    if (event.key !== "Escape" || !event.target.closest("[data-menu]")) return false;
    shutMenuToOpener();
    return true;
  }
  if (event.key === "Tab") closeMenu();
  const act = MENU_KEYS[event.key];
  if (act) act(menu);
  return Boolean(act);
}

/** Enter and Space activate the focused conversation row. Nested controls
 * retain their own keyboard behavior. */
function projectRowKey(event) {
  if (!event.target.matches("[data-project-conversation]")) return false;
  if (event.key !== "Enter" && event.key !== " ") return false;
  const row = event.target.closest(".inbox-entry");
  openEntry(entryOf(row.dataset.key, row), row);
  return true;
}

function onListKeydown(event) {
  if (!menuKey(event) && !projectRowKey(event)) return onCaptureKeydown(event);
  event.preventDefault();
  event.stopPropagation();
}

// ---- project blocks -----------------------------------------------------------
//
// What a block's head can do: fold, open its project agent's chat, create a
// workspace on the create surface scoped to its project, and hide it directly.
// The control above every block creates a new project. Which press is which
// is the table BLOCK_CONTROLS, up with the other control tables.

/** Chat opens the project agent's conversation by its row's own path, listed
 *  or not (#1215). A block no project listing names has no agent entry; its
 *  route is the same project destination. */
function chatInBlock(control) {
  const block = blockOf(control.dataset.projectChat);
  if (!block) return;
  const entry = block.agentEntry || { ...block, kind: PROJECT_AGENT, projectId: block.id };
  openEntry(entry, control);
}

/** The + opens the create surface on this block's project, with the block
 *  unfolded so the new row has somewhere visible to land. The create surface
 *  talks to one bridge — the machine this block is on — which knows its
 *  projects by the bare id it minted. */
function createInBlock(projectKey) {
  const block = blockOf(projectKey);
  expandFold(projectKey);
  closeMenu();
  if (!block) return;
  openCreateWorkspaceWizard({
    projectId: block.id,
    deviceId: block.deviceId,
    projectName: block.name,
    fixedProject: true,
    navigate: goFromInbox,
  });
}

/** Put a block away: it goes from the rail, and everything cached under it on
 *  its own machine goes with it (core/projectHide.js). Every block
 *  offers it, and the fold the user had set for it goes too — a fold is about a
 *  block that is there, and this one is not coming back the same way. The rail
 *  repaints off the feed the drop delivers. */
function hideBlock(projectKey) {
  const block = blockOf(projectKey);
  closeMenu();
  if (!block) return;
  folds.delete(projectKey);
  void writeFolds();
  void hideProject({ deviceId: block.deviceId, projectKey });
}

function offersNewWorkspace() {
  const support = environmentNavigation.creationSupport || environmentNavigation.support || {};
  return App.deviceFilter ? support[App.deviceFilter] === true : Object.values(support).some(Boolean);
}

/** The one control above every block, and the rail head's own: a project the
 * account does not have yet. The sheet honors the rail's device filter or asks
 * explicitly when the rail is showing every device. */
export function openNewProject() {
  if (offersNewWorkspace()) return openCreateWorkspaceWizard({ deviceId: App.deviceFilter || undefined, fixedProject: false, navigate: goFromInbox });
  openNewRepo((project, target) => {
    // A project is a template, so a fresh one opens the rail standing in it
    // rather than its own checkout (core/projectModel.js) — the block is where
    // the first workspace is made.
    //
    // The machine that made it is the machine it is on: the answer to a fresh
    // project.create is not a feed row and carries no device of its own, and a
    // device-less route is resolved by asking every machine — which would hand
    // the reader another machine's project of the same number.
    goFromInbox(projectRoute({ ...project, deviceId: target.id }));
    refreshFeed(target.id);
  }, {
    devices: App.devices.filter(device => !environmentNavigation.createSupport?.[device.id]),
    defaultDeviceId: App.deviceFilter,
    callRpcFor: creationCall,
  });
}

/** A fold is the user's, and it holds: across the feed, and across reloads. */
function toggleFold(projectKey) {
  const block = blockOf(projectKey);
  if (!block) return;
  folds.set(projectKey, !blockIsFolded(block, folds));
  if (foldRecord) void writeFolds();
  else draw();
}

/** Creating a branch gives the new row somewhere visible to land. */
function expandFold(projectKey) {
  const block = blockOf(projectKey);
  if (!block || !blockIsFolded(block, folds)) return;
  folds.set(projectKey, false);
  if (foldRecord) void writeFolds();
  else draw();
}

function openProjectsConversation(entry, control) {
  const projectOrigin = {
    key: entry.key,
    projectKey: entry.projectKey,
    heading: control.hasAttribute("data-project-chat"),
    recent: Boolean(control.closest(".inbox-recent")),
  };
  const row = entry.kind === PROJECT_AGENT
    ? { ...entry, kind: CHAT_ROW, route: conversationRoute({ ...entry, kind: "project" }) }
    : { ...entry, kind: TASK_ROW };
  return openConversation(row, { projectOrigin });
}

function openEntry(entry, control) {
  if (!entry) return;
  if ([PROJECT_AGENT, TRACKER_TASK].includes(entry.kind)) {
    if (entry.route) openProjectsConversation(entry, control);
    return;
  }
  void markSeen(entry.entityId);
  if (entry.route) goFromInbox(entry.route);
}

async function toggleMute(entry) {
  if (!entry) return;
  const muted = !entry.muted;
  closeMenu();
  await optimisticVerb(entry, {
    write: () => patchFeedRow(entry.deviceId, entry, { muted }),
    call: () => verbCall(entry, `${muted ? "mute" : "unmute"} this item`)("entity.mute", { entity_id: entry.entityId, muted }),
    failureSummary: `Couldn't ${muted ? "mute" : "unmute"} ${entry.branch || "this item"}`,
  });
}

/** Stop watching a watched task's row (#125) — its Mute. The cached list
 *  says so at once, which takes the row away and says the same on the Tasks
 *  tab; the push that follows the unwatch confirms it, and a refusal puts the
 *  watch back. Until the list agrees the row is held away (`unwatched`). */
async function unwatchTask(entry) {
  if (!entry) return;
  closeMenu();
  const context = contextFor(entry.deviceId), identity = deviceContextIdentity(entry.deviceId), session = deviceSession(entry.deviceId);
  const accept = () => contextFor(entry.deviceId) === context && deviceContextIdentity(entry.deviceId) === identity
    && deviceSession(entry.deviceId) === session && (!context || context.active());
  const failureSummary = `Couldn't stop watching ${entry.name}`;
  let owner;
  await optimisticVerb(entry, {
    write: async () => {
      owner = await markCachedWatch(entry, false, accept);
      unwatched.set(entry.key, { owner, stampMs: null });
      return async () => {
        await settleTaskWatchMutation(owner, { rollback: true, accept });
        if (unwatched.get(entry.key)?.owner === owner) unwatched.delete(entry.key);
      };
    },
    call: async () => {
      const contentRead = await captureTaskContentRead({ deviceId: entry.deviceId, projectId: entry.projectId });
      if (!accept()) throw new Error("This task's session changed before sending the action.");
      const answer = await verbCall(entry, "stop watching this task")("tasks.unwatch", { task_id: entry.taskId });
      validateUnwatchAnswer(entry, answer);
      const accepted = await settleTaskWatchMutation(owner, { answer, contentRead, accept });
      if (unwatched.get(entry.key)?.owner !== owner) return;
      if (accepted) unwatched.set(entry.key, { owner, stampMs: Date.parse(answer?.task?.updated_at || "") || entry.updatedMs });
      else unwatched.delete(entry.key);
    },
    failureSummary,
  }).catch((error) => {
    if (unwatched.get(entry.key)?.owner === owner) unwatched.delete(entry.key);
    showRowError(entry.key, error);
    notifyError(failureSummary, messageOf(error));
  });
}

function validateUnwatchAnswer(entry, answer) {
  if (!answer || !Object.hasOwn(answer, "task")) return;
  const task = answer.task;
  if (task?.id !== entry.taskId || task.project_id !== entry.projectId || task.watched !== false || typeof task.body !== "string") {
    throw new Error("Expected a matching full task unwatch response");
  }
}

/** Catalogue optimism, its row note and shared watch owner commit together. */
async function markCachedWatch(entry, watched, accept) {
  const owner = await beginTaskWatchMutation({ deviceId: entry.deviceId, projectId: entry.projectId }, entry.taskId, { watched, accept });
  if (!owner) throw new Error("Could not save this task's watch change.");
  return owner;
}

/** Move the row to Recent until a new user or agent message. Nothing is
 *  destroyed, nothing is silenced: for a row with a conversation the daemon
 *  remembers how far every agent conversation had got, and the next message
 *  past any of those markers brings the row back by itself. The dismiss names
 *  the row the way
 *  dismissParamsOf says: an entity by its id, an entity-less row by what it is.
 *
 *  The row moves optimistically on the tap and returns to Inbox if the daemon
 *  refuses. */
async function dismissEntry(entry) {
  const params = entry && dismissParamsOf(entry);
  if (!params) return;
  closeMenu();
  await optimisticVerb(entry, {
    write: () => patchFeedRow(entry.deviceId, entry, { dismissed: true }),
    call: async () => {
      // Clearing an unread row also acknowledges its unread notification. The
      // dismissal controls placement, but preserving read state avoids an
      // obsolete badge if the entry later returns.
      const call = verbCall(entry, "clear this item");
      if (entry.state === "unread" && entry.entityId) {
        await call("entity.seen", { entity_id: entry.entityId });
      }
      await call("entity.dismiss", params);
    },
    failureSummary: `Couldn't clear ${entry.branch || "this item"}`,
  });
}

/** The RPC behind Done on a branch. It DELETES: the branch (where the bridge
 *  deletes it, `target.deletesBranch`), its checkout and its records go,
 *  which is what Done on a branch means. It is not refused for the state of
 *  the work — what the destruction costs came down with the row and was
 *  confirmed through. */
export async function finishWorkItem(target, optionId = BRANCH_DONE_OPTION) {
  const call = verbCall(target, finishDoing(target));
  sayBranchFinishNotice(target, await sendBranchFinish(target, call, optionId));
  // Done ends the work, and an ending is an attention event. The user did this
  // here, so this entry is already read. The task an unmerged branch leaves
  // behind is NOT: it comes back to the inbox asking for somebody, and the
  // event naming the branch it lost is the whole point of it coming back.
  await noteSelfAction(target.entityId, target.taskEnded ? target.taskId : null);
}

/** The workspace is gone; say why a requested branch deletion was refused or
 *  why a deleted branch could not be restored. */
function sayBranchFinishNotice(target, answer) {
  const notice = branchFinishNotice(target.branch, answer);
  if (notice) notifyError(notice.summary, notice.detail);
}

/** What Done does, in the words a refusal names it by. */
function finishDoing(target) {
  return target.deletesBranch ? "delete this branch" : "remove this checkout";
}

/** Send Done's `branch.finish`. A deletion goes out only on the verdict of
 *  the greeting the machine's current session is on (#87): the cache said the
 *  bridge deletes when the confirmation was drawn, but a session adopted since
 *  may be an older bridge whose hello has not answered, and it would drop the
 *  word. So the send waits on that greeting, and a bridge that keeps the
 *  branch is refused in words rather than sent a word it would drop. */
async function sendBranchFinish(target, call, optionId) {
  const send = (deletesBranch) =>
    call("branch.finish", branchFinishParams(optionId, { projectId: target.projectId, branch: target.branch, deletesBranch }));
  if (!target.deletesBranch) return send(false);
  const context = contextFor(target.deviceId);
  const request = context && (await whenGreeted(context, () => {
    if (context.adapter?.capabilities?.branches?.finishDelete !== true) throw new Error(branchDeleteTooOld(target.deviceName));
    return send(true);
  }));
  if (!request) throw new Error(awayRefusal(finishDoing(target), context));
  return request.sent;
}

async function finishEntry(entry) {
  if (!entry) return;
  // What Done on this machine does to the branch, from the cache (#87).
  const target = { ...entry, deletesBranch: await readBranchDelete(entry.deviceId) };
  if (!(await confirmAction(branchDoneConfirm(target)))) return;
  // Confirmation is the decisive moment: the row goes now, and the git work
  // (and the push that confirms it) carries on behind it.
  await optimisticVerb(entry, {
    write: () => removeFeedRow(entry.deviceId, entry),
    call: () => finishWorkItem(target),
    failureSummary: branchFinishFailureSummary(entry.branch),
  });
}

/** Put a finished workspace away in one tap. Done removes it: the bridge
 * re-measures the work at execution time, stops every agent and terminal
 * standing in it, hands its checkouts back and walks the root away. No
 * confirmation, because the bridge does not offer Done until the work is
 * already in a remote. */
async function finishWorkspace(entry) {
  if (!entry || entry.kind !== "workspace" || !entry.canFinish || workspacesBeingFinished.has(entry.key)) return;
  workspacesBeingFinished.add(entry.key);
  errors.delete(entry.key);
  draw();
  try {
    await verbCall(entry, "archive this workspace")("workspace.finish", { workspace_id: entry.workspaceId });
    workspaces = workspaces.filter((workspace) => workspace.workspaceKey !== entry.workspaceKey);
    leaveFinishedWorkspace(entry);
  } catch (error) {
    errors.set(entry.key, messageOf(error));
  } finally {
    workspacesBeingFinished.delete(entry.key);
    draw();
  }
  await refreshFeed();
}

/** A surface standing in a workspace that is gone has nothing behind it, so
 *  the page leaves for the project the workspace belonged to. A reader
 *  somewhere else is left where they are. */
function leaveFinishedWorkspace(entry) {
  const route = App.route;
  if (route?.name !== "workspace") return;
  if (route.workspaceId !== entry.workspaceId || route.deviceId !== entry.deviceId) return;
  goFromInbox(projectRoute({ id: entry.projectId, deviceId: entry.deviceId }));
}

function showRowError(key, error) {
  errors.set(key, messageOf(error));
  draw();
}

// The rows a verb is in flight for, so a second tap on one is not a second
// verb. What `isPending` answered while the rail kept its moves in memory.
const acting = new Set();

/**
 * One press that moves a row: the move is written into the cache, the verb is
 * sent, and the push that follows confirms it.
 *
 * The cache is the only thing a view reads, so writing there is the whole of
 * showing the move — every surface holding the row hears it, and the move
 * outlives a remount and a reload. A bridge that refuses puts back exactly
 * what was there and says so on the row.
 */
export async function optimisticVerb(entry, { write, call, failureSummary }) {
  if (acting.has(entry.key)) return;
  // Fence the intent before its first awaited cache write, and retain that
  // authority through rollback even when the nested RPC has already settled.
  return wrapTaskMutationCall(entry.deviceId, "entity.dismiss", async () => {
    acting.add(entry.key);
    errors.delete(entry.key);
    try {
      const undo = await write();
      try {
        await call();
      } catch (error) {
        await undo();
        showRowError(entry.key, error);
        notifyError(failureSummary, messageOf(error));
      }
    } finally {
      acting.delete(entry.key);
    }
  });
}

let mounted = false;
let stopSubscriptions = [];

/** Let a rail that is leaving release its callbacks, including captures that
 *  can settle after its DOM has gone. The app normally keeps the rail mounted;
 *  a test or an account teardown may remove it. */
export function unmountInboxList() {
  if (!mounted) return;
  mounted = false;
  $("#inbox-list")?.removeEventListener("focusout", onCaptureBlur);
  stopSubscriptions.forEach((stop) => stop());
  stopSubscriptions = [];
  foldRecord?.dispose();
  recentRecord?.dispose();
  menuRecord?.dispose();
  watchedTasks?.dispose();
  watchedTasks = null;
  environmentWatcher?.dispose();
  environmentWatcher = null;
  environmentNavigation = {};
  conversations?.dispose();
  conversations = null;
  scrollByView.clear();
  clock?.dispose();
  clock = null;
  document.removeEventListener("pointerdown", onOutsideMenu);
  foldRecord = null;
  recentRecord = null;
  menuRecord = null;
  disposeCaptureRows();
}

// Keep the task editor and its styles out of the shell until creation is requested.
async function openCreateEditor(kind, projectKey, anchor) {
  if (kind === "project") {
    const deviceId = App.deviceFilter;
    const devices = App.devices.filter(device => !deviceId || device.id === deviceId);
    const screen = openInboxProject({ deviceId, devices, anchor, navigate: openCreated });
    await screen.ready.catch(error => notifyError("Could not open New Project", messageOf(error)));
    return;
  }
  const owner = conversations;
  try {
    const { openInboxCreate } = await import("./inboxCreate.js");
    if (owner !== conversations || !anchor.isConnected || anchor.closest("[inert]")) return;
    openInboxCreate(kind, {
      projects, workspaces, projectKey, anchor, environmentNavigation, items, runs, devices: App.devices,
      getProjects: () => projects, deviceId: App.deviceFilter, navigate: openCreated,
    });
  } catch (error) {
    notifyError("Could not open the editor", messageOf(error));
  }
}

function openHeaderCreation(kind, projectKey, anchor) {
  if (kind !== "workspace") return openCreateEditor(kind, projectKey, anchor);
  setPanelOpen(false);
  return openNewProject();
}

/** What creation made is an explicit open: the page goes to it, and a floating
 *  panel gets out of its way. */
const openCreated = route => goFromInbox(route);

/** A row of the Inbox opens its conversation beside the page, which stays put. */
const openRow = row => row && openConversation(row);

/** Mount once. Re-entrant: a reconnect calls this again and it just repaints. */
export function mountInboxList() {
  if (mounted) {
    draw();
    return;
  }
  mounted = true;
  environmentWatcher = followEnvironmentNavigation(() => App.devices, context => {
    environmentNavigation = context;
    draw();
  });
  conversations = createConversationInbox({
    redraw: draw,
    open: openRow,
    create: openHeaderCreation,
    renderTask: (entry, render) => watchedTasks.renderEntry(entry, render),
    jump: openJumpFrom,
    onDeviceFilter: id => void rememberDeviceFilter(id),
  });
  clock = createInboxClock(draw);
  folds = new Map();
  recentOpen.clear();
  openMenuKey = null;
  foldRecord = watchUiState(foldAddress, (saved) => {
    folds = new Map(saved?.entries || []);
    draw();
  });
  recentRecord = watchUiState(recentAddress, (saved) => {
    recentOpen.clear();
    for (const [key, value] of saved?.entries || []) {
      // Older clients saved a project-level Recent alongside workspace folds.
      if (key !== "projects") recentOpen.set(key, value);
    }
    draw();
  });
  menuRecord = watchUiState(menuAddress, (saved) => {
    openMenuKey = saved?.key || null;
    syncMenuDismissal();
    draw();
  });
  initCaptureRows({ onChange: draw, entryOf });
  watchedTasks = followWatchedTasks({ onChange: draw });
  // The account listing is a separate cache record from the feed.
  stopSubscriptions = [
    onDevicesChanged(draw),
    subscribePendingCaptures(draw),
    subscribeConversation(draw),
    subscribeLayout(() => { if (!paneShown("list")) conversations?.closeMenus(); }),
    subscribeOptimistic(INBOX_SCOPE, draw),
    subscribeFeed((next) => {
      // Which machines the rail lists is the picker's, and it is answered once,
      // here: everything below paints whatever this snapshot holds.
      wholeFeed = next || {};
      snapshot = filterByDevice(next, App.deviceFilter);
      items = snapshot.items || [];
      runs = snapshot.runs || [];
      pendingLifecycle = snapshot.pending || [];
      projects = snapshot.projects || [];
      workspaces = snapshot.workspaces || [];
      const live = new Set([
        ...items.map(entryKeyOf),
        ...workspaces.map(workspaceEntryKey),
        ...watchedTaskRows().map(keyOf),
      ]);
      for (const key of errors.keys()) if (!live.has(key)) errors.delete(key);
      const merged = mergedItems();
      // Every verb that names only an entity — a read report, a self-action —
      // finds its row, and so its device, through this.
      indexRowsByEntity(merged);
      reconcileOptimistic(INBOX_SCOPE, merged, { keyOf: entryKeyOf });
      draw();
    }),
  ];
  draw();
}

/** Repaint so the entry the route stands on is the marked one. */
export function inboxListRouteChanged() {
  if (mounted) draw();
}
