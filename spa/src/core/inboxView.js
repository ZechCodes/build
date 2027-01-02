import { noticeInThisSpace } from "./spaceNotices.js";
import { loadInboxCreate } from "./appChunks.js";
import { ChunkUnavailable } from "./loadChunk.js";
import { loadAlerts } from "./alertStore.js";
import { createConversationInbox } from "./conversationInbox.js";
import { followEnvironmentNavigation } from "./environmentNavigation.js";
import { $ } from "../dom.js";
import { App, go } from "../app.js";
import { onDevicesChanged } from "../devices.js";
import { refreshFeed, subscribeFeed } from "./taskFeed.js";
import { branchDeleteTooOld, entryKeyOf } from "./inbox.js";
import { BRANCH_DONE_OPTION, branchFinishParams, branchFinishNotice } from "./branchFinish.js";
import { reconcileOptimistic } from "./optimistic.js";
import { notifyError } from "./notify.js";
import { wrapTaskMutationCall } from "./taskMutationFence.js";
import { paneShown, setPanelOpen, subscribeLayout } from "./layoutController.js";
import { goFromInbox } from "./inboxShell.js";
import { deviceKey, splitDeviceKey } from "./deviceKey.js";
import { indexRowsByEntity, markSeen, noteSelfAction } from "./inboxSeen.js";
import { contextFor, whenGreeted } from "./deviceContexts.js";
import { filterByDevice, rememberDeviceFilter } from "./deviceFilter.js";
import { accepts, onlyChosen } from "./inboxFilters.js";
import { openConversation, openConversationPage, selectedConversationKey, subscribeConversation } from "./conversationHost.js";
import { taskConversationKey } from "./inboxConversations.js";
import { mountInboxSearch } from "./toolbar.js";
import { awayRefusal, creationCall, verbCall } from "./inboxDevices.js";
import { projectRoute } from "./projectModel.js";
import { isProjectSettings } from "./projectSettingsRoute.js";
import { projectReturnTarget } from "./navigationRoutes.js";
import { followInboxFolds } from "./inboxFolds.js";
import { openCreateWorkspaceWizard } from "./createWorkspaceWizard.js";
import { openInboxProject } from "./inboxCreateProject.js";
import { openNewRepo } from "../sheets/newRepo.js";
import "../styles/shell.css";
import { shellSelection } from "./shell.js";
import { messageOf } from "./text.js";
import { followWatchedTasks } from "./watchedTaskFollower.js";
import { createInboxTaskWatch } from "./inboxTaskWatch.js";
import { createInboxRowActions } from "./inboxRowActions.js";
import { createInboxClock } from "./inboxClock.js";
import { createPace } from "./updatePace.js";

let conversations = null;
let chooseGrouping;

// Give the new space a fresh frame. Ordinary row removal deliberately keeps
// animated copies, and hidden filter and search panels retain their markup.
export function resetSpaceInbox() {
  if (!mounted) return;
  unmountInboxList();
  $("#inbox-list").replaceChildren();
  $("#inbox-header").replaceChildren();
  wholeFeed = {};
  mountInboxList({ onGrouping: chooseGrouping });
}

let items = [];
let runs = [];
// The feed before the picker narrowed it. The Inbox takes it whole and filters
// by machine itself, so its counts cover what a filter hides.
let wholeFeed = {};
let projects = [];
let workspaces = [];
const scrollByView = new Map();
let view = "inbox";
// What the user has said of each block's fold (project key → folded). A block
// they have said nothing about folds as the face decides. Remembered on this
// device.
let folds = new Map();
let foldRecord = null;
// The watched tasks, followed through the cache
// while the rail is mounted.
let watchedTasks = null;
let clock = null;
let environmentNavigation = {};
let environmentWatcher = null;
const taskWatch = createInboxTaskWatch({ optimisticVerb, redraw: () => draw() });
let rowActions = null;
const everyWatchedTaskRow = options => (watchedTasks?.entries(options) || [])
  .map(entry => ({ ...entry, key: taskConversationKey(entry) })).filter(entry => !taskWatch.heldAway(entry));

export const INBOX_SCOPE = "inbox";

// The read cursor has its own module (core/inboxSeen.js); its callers still
// find it here.
export { markSeen, noteSelfAction };

/** Paint the grouping chosen in the Inbox header. */
export function setInboxView(next) {
  if (next === view) return;
  view = next;
  draw();
}

/** What the Inbox groups: every machine's rows. It narrows them itself. */
const inboxFeed = () => ({
  projects: wholeFeed.projects || [], workspaces: wholeFeed.workspaces || [], items: wholeFeed.items || [],
  runs: wholeFeed.runs || [], devices: wholeFeed.devices || {}, tasks: everyWatchedTaskRow({ includeFinished: true }),
});

const followInboxTasks = () => watchedTasks?.follow(wholeFeed.projects || []);
const scrollerOf = (list) => list.querySelector(":scope > .inbox-scroll") || list;

function resetGrouping(list) {
  scrollByView.set(list.dataset.view, scrollerOf(list).scrollTop);
  list.dataset.view = view;
  list.replaceChildren();
}

const pace = createPace(paintInbox);

/** Draw at once: for what the user did, and for what the feed delivers, which
 *  has already waited its turn (core/taskFeed.js). */
function draw() { pace.now(); }

/** Draw for an update nobody asked for, together with the others behind it. */
const drawSoon = () => pace.soon();

function paintInbox() {
  followInboxTasks();
  const deviceIds = App.devices.map(device => device.id);
  rowActions?.follow(deviceIds);
  void loadAlerts(deviceIds);
  const list = $("#inbox-list");
  if (!list || !conversations) return;
  const switched = list.dataset.view !== view;
  if (switched) resetGrouping(list);
  const now = Date.now();
  const feed = inboxFeed();
  const deadline = conversations.update({
    list, route: App.route, selectedAgentId: shellSelection().get(), devices: App.devices, now, feed,
    activeKey: selectedConversationKey(), deviceFilter: App.deviceFilter, face: view, folds,
    workspace: offersNewWorkspace(),
  });
  clock?.update(deadline, now);
  if (switched) scrollerOf(list).scrollTop = scrollByView.get(view) || 0;
}

const projectOf = (projectKey) => projects.find(project => (project.projectKey || deviceKey(project.deviceId, project.id)) === projectKey) || splitDeviceKey(projectKey);

/** The project's page as the reader last had it, like its name in the toolbar.
 *  Standing in a project's settings is not standing on its page. */
async function openProjectPage(projectKey) {
  const project = projectOf(projectKey);
  if (!project) return;
  const standing = App.route;
  const { route } = await projectReturnTarget(project, { route: isProjectSettings(standing) ? {} : standing });
  if (App.route === standing) goFromInbox(route);
}

function offersNewWorkspace() {
  const support = environmentNavigation.creationSupport || environmentNavigation.support || {};
  return Object.entries(support).some(([deviceId, supported]) => supported && accepts(App.deviceFilter, deviceId));
}

/** The device a new thing starts on: the one the Inbox is narrowed to. With
 *  none or several chosen the editor asks, as it does for the whole account. */
const creationDevice = () => onlyChosen(App.deviceFilter);

/** The one control above every block, and the rail head's own: a project the
 * account does not have yet. The sheet honors the rail's device filter or asks
 * explicitly when the rail is showing every device. */
export function openNewProject() {
  if (offersNewWorkspace()) return openCreateWorkspaceWizard({ deviceId: creationDevice() || undefined, fixedProject: false, navigate: goFromInbox });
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
    defaultDeviceId: creationDevice(),
    callRpcFor: creationCall,
  });
}

function toggleFold(projectKey) {
  folds.set(projectKey, !folds.get(projectKey));
  void foldRecord?.write(folds);
  draw();
}

/** The RPC behind Done on a branch. It DELETES: the branch (where the bridge
 *  deletes it, `target.deletesBranch`), its checkout and its records go,
 *  which is what Done on a branch means. It is not refused for the state of
 *  the work — what the destruction costs came down with the row and was
 *  confirmed through. */
export async function finishWorkItem(target, optionId = BRANCH_DONE_OPTION) {
  const call = verbCall(target, finishDoing(target));
  const report = noticeInThisSpace(sayBranchFinishNotice);
  report(target, await sendBranchFinish(target, call, optionId));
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
  const report = noticeInThisSpace(notifyError);
  // Fence the intent before its first awaited cache write, and retain that
  // authority through rollback even when the nested RPC has already settled.
  return wrapTaskMutationCall(entry.deviceId, "entity.dismiss", async () => {
    acting.add(entry.key);
    try {
      const undo = await write();
      try {
        await call();
      } catch (error) {
        await undo();
        draw();
        report(failureSummary, messageOf(error));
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
  stopSubscriptions.forEach((stop) => stop());
  stopSubscriptions = [];
  foldRecord?.dispose();
  environmentWatcher?.dispose();
  environmentWatcher = null;
  environmentNavigation = {};
  rowActions?.dispose();
  rowActions = null;
  conversations?.dispose();
  conversations = null;
  // Last: putting away an open question paints its row once more.
  watchedTasks?.dispose();
  watchedTasks = null;
  pace.stop();
  scrollByView.clear();
  clock?.dispose();
  clock = null;
  foldRecord = null;
}

// The editor may still be loading when its opener goes away.
async function openCreateEditor(kind, projectKey, anchor) {
  const report = noticeInThisSpace(notifyError);
  if (kind === "project") {
    const devices = App.devices.filter(device => accepts(App.deviceFilter, device.id));
    const screen = openInboxProject({ deviceId: creationDevice(), devices, anchor, navigate: openCreatedProject });
    await screen.ready.catch(error => report("Could not open New Project", messageOf(error)));
    return;
  }
  const owner = conversations;
  try {
    const { openInboxCreate } = await loadInboxCreate();
    if (owner !== conversations || !anchor.isConnected || anchor.closest("[inert]")) return;
    openInboxCreate(kind, {
      projects, workspaces, projectKey, anchor, environmentNavigation, items, runs, devices: App.devices,
      getProjects: () => projects, deviceId: creationDevice(), navigate: openCreated,
    });
  } catch (error) {
    if (!(error instanceof ChunkUnavailable)) report("Could not open the editor", messageOf(error));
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

/** Open the new project with its coordinator and expose the conversation in the Inbox. */
export async function openCreatedProject(route) {
  if (!route.agent) return goFromInbox(route);
  const inbox = conversations;
  const accepted = await openConversationPage(route, go);
  if (accepted && inbox === conversations) inbox?.showIdle();
  return accepted;
}

/** A row of the Inbox opens its conversation beside the page, which stays put. */
function openRow(row) {
  if (!row) return;
  if (view !== "projects") return openConversation(row);
  const projectOrigin = { key: row.key, projectKey: row.projectKey };
  const opened = openConversation(row, { projectOrigin });
  return opened === false ? openConversation(row) : opened;
}

/** Mount once. Re-entrant: a reconnect calls this again and it just repaints. */
export function mountInboxList({ onGrouping = setInboxView } = {}) {
  if (mounted) {
    draw();
    return;
  }
  mounted = true;
  chooseGrouping = onGrouping;
  environmentWatcher = followEnvironmentNavigation(() => App.devices, context => {
    environmentNavigation = context;
    drawSoon();
  });
  rowActions = createInboxRowActions({ redraw: draw, taskWatch });
  conversations = createConversationInbox({
    redraw: draw,
    open: openRow,
    openProject: openProjectPage,
    create: openHeaderCreation,
    renderTask: (entry, render) => watchedTasks.renderEntry(entry, render),
    mountSearch: mountInboxSearch, onGrouping, onProjectToggle: toggleFold,
    rowActions,
    onDeviceFilter: deviceIds => void rememberDeviceFilter(deviceIds),
  });
  clock = createInboxClock(draw);
  folds = new Map();
  foldRecord = followInboxFolds((saved) => {
    folds = saved;
    draw();
  });
  watchedTasks = followWatchedTasks({ onChange: drawSoon });
  // The account listing is a separate cache record from the feed.
  stopSubscriptions = [
    onDevicesChanged(drawSoon),
    subscribeConversation(draw),
    subscribeLayout(() => { if (!paneShown("list")) conversations?.closeMenus(); }),
    subscribeFeed((next) => {
      // Which machines the rail lists is the picker's, and it is answered once,
      // here: everything below paints whatever this snapshot holds.
      wholeFeed = next || {};
      const snapshot = filterByDevice(next, App.deviceFilter);
      items = snapshot.items || [];
      runs = snapshot.runs || [];
      projects = snapshot.projects || [];
      workspaces = snapshot.workspaces || [];
      // Every verb that names only an entity — a read report, a self-action —
      // finds its row, and so its device, through this.
      indexRowsByEntity(items);
      reconcileOptimistic(INBOX_SCOPE, items, { keyOf: entryKeyOf });
      draw();
    }),
  ];
  draw();
}

/** Repaint so the entry the route stands on is the marked one. */
export function inboxListRouteChanged() {
  if (mounted) draw();
}
