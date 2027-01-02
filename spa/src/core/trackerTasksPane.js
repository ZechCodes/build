import { mountTaskSecretForm } from "./taskSecretForm.js";
import { pendingTaskCreateHtml, taskSecretFormStatusHtml } from "./taskSecretRender.js";
import { projectColumnsAddress, readProjectColumns } from "./projectColumnsCache.js";
import { registerScopedSync, projectSyncScope } from "./scopedSyncRegistry.js";
import { scopedSyncOwns, wakeScopedSync } from "./scopedSyncRuntime.js";
import { agentModelsFromFeed } from "./agentModelBadge.js";
// Project and workspace Tasks share the dashboard and its search. Menu
// selectors can narrow the tracked query. The search term never does.
import { messageOf } from "./text.js";
import { hashFromRoute } from "./router.js";
import { bridgeCapabilities, watchChanges } from "./changeEvents.js";
import { tasksPushKinds } from "./trackerPush.js";
import { spaceErrorNotice } from "./spaceNotices.js";
import {
  tasksAddress,
  tasksQueryAddress,
  tasksRecord,
  listAskedAt,
  readTasksCached,
  readTasksQueryCached,
  writeTasksQueryRecord,
  writeTasksRecord,
  writeTaskListRecords,
  TRACKER_TASKS_QUERY_KIND,
} from "./trackerCache.js";
import { cachedSubKeys, subscribeCache } from "./localCache.js";
import { foldTasksPage, pagesTasks, pullTaskPages } from "./trackerPages.js";
import { nextTaskRead } from "./taskReadOrder.js";
import { captureTaskContentRead, observeTaskContent, retireTaskContent } from "./taskContentAuthority.js";
import { createReadRetry } from "./transientRead.js";
import { trailingRead } from "./trailingRead.js";
import { deviceSession, deviceWatch } from "./deviceReconnect.js";
import {
  chosenOf,
  NO_FILTERS,
  queryFilters,
  searchResults,
  filterTasks,
  filterOptions,
  taskListParams,
  taskListCacheParams,
  narrowsTheRead,
  sortTasks,
} from "./trackerFilters.js";
import { actorName } from "./trackerLineWords.js";
import { projectBadgeAt } from "./environmentIdentity.js";
import { agentLabels, assigneeOptions, projectName, selectedOptionId, assignableAgents } from "./trackerAssignee.js";
import { mountTasksChrome } from "./trackerPaneChrome.js";
import { paintTaskRows } from "./trackerTasksBody.js";
import { dashboardSections, doneSessionStart, doneSinceCutoff } from "./trackerDashboardModel.js";
import { readUserSession, userSessionAddress, writeListedUserSession } from "./userSessionCache.js";
import { readReviewSupport, reviewSupportAddress } from "./taskReviewSupport.js";
import { readReviewRowFacts, reviewRowsAddress } from "./taskReviewRowFacts.js";
import { needsYouRuleAddress, readNeedsYouRule } from "./needsYouRule.js";
import { DEFAULT_DASHBOARD_TAB, dashboardTabIds, paintTaskDashboard } from "./trackerDashboardRender.js";
import { createTrackerTaskDetailsFeed } from "./trackerTaskDetailsFeed.js";
import { createSnoozeClock } from "./snoozeClock.js";
import { createTaskUnreadDisplayOwner } from "./taskUnreadDisplay.js";
import { createTrackerAgentActivityFeed } from "./trackerAgentActivityFeed.js";
import { openAssigneePicker } from "./trackerAssigneePicker.js";
import { clearAcceptedFilingDraft, openTaskComposer } from "./taskComposer.js";
import { labelsOf } from "./trackerFilters.js";
import { uiAddress, watchUiState } from "./localUiState.js";
import { subscribeReferenceIndex } from "./referenceIndex.js";
import { createTaskPaneChoiceReads } from "./taskPaneSummaryReads.js";
import { syncTaskProgressPulse } from "./taskProgressPulse.js";
import { wrapTaskMutationCall } from "./taskMutationFence.js";
import { writeSummaryTask } from "./taskSummaryCache.js";
import { createSubtaskPaneFeed } from "./trackerSubtaskPaneFeed.js";
import { createLaterView } from "./trackerLaterView.js";
import { loadAlertDrafts, onAlertDraftsChanged } from "./alertDrafts.js";
import { keepsAlerts, loadAlerts, onAlertsChanged } from "./alertStore.js";
import { alertsAt } from "./attentionBubble.js";
import { createNeedsYouRows, needsYouAlerts } from "./needsYouAlerts.js";

export const TASK_PAGE_SIZE = 25;
/** The control under a press inside `element` matching `selector`, the
 *  press claimed for it; null when the press was elsewhere. */
function pressedIn(element, event, selector) {
  const control = event.target.closest(selector);
  if (!control || !element.contains(control)) return null;
  event.preventDefault();
  return control;
}

const LEGACY_QUERY_FIELDS = new Set(["project_id", "state", "status", "label", "assignee"]);
const LEGACY_QUERY_KEY_LIMIT = 32;
const LEGACY_QUERY_RECORD_LIMIT = 8;

function legacyPaneQueryParams(sub, canonical) {
  try {
    if (sub === JSON.stringify(canonical)) return null;
    const params = JSON.parse(sub);
    if (Object.keys(params).some((key) => !LEGACY_QUERY_FIELDS.has(key))) return null;
    return JSON.stringify(taskListCacheParams(params)) === JSON.stringify(canonical) ? params : null;
  } catch { return null; }
}

const validLegacyPaneQuery = (cached) => Array.isArray(cached?.value?.tasks)
  && cached.value.tasks.every((task) => typeof task?.id === "string" && task.id.length > 0);

async function readLegacyPaneQueries(deviceId, projectId, aliases) {
  let newest;
  for (const params of aliases) {
    const cached = await readTasksQueryCached(deviceId, projectId, params);
    if (!validLegacyPaneQuery(cached)) continue;
    if (!newest || listAskedAt(cached) > listAskedAt(newest.cached)) newest = { cached, params };
  }
  return newest;
}

async function readCachedPaneQuery(deviceId, projectId, params, visibilityPreviews) {
  const canonical = await readTasksQueryCached(deviceId, projectId, params);
  if (canonical) return { cached: canonical, params };
  // Read matching pre-canonical cache addresses without copying their bytes
  // into a newer authority. Their read order and actual origin remain intact.
  // The fallback window bounds both storage enumeration and deserialization:
  // at most 32 keys and eight alias records, read one at a time.
  const subs = await cachedSubKeys(deviceId, projectId, TRACKER_TASKS_QUERY_KIND, LEGACY_QUERY_KEY_LIMIT);
  const aliases = subs.map((sub) => legacyPaneQueryParams(sub, params)).filter(Boolean).slice(0, LEGACY_QUERY_RECORD_LIMIT);
  let legacy = await readLegacyPaneQueries(deviceId, projectId, aliases);
  let remaining = LEGACY_QUERY_RECORD_LIMIT - aliases.length;
  for (const previewParams of visibilityPreviews) {
    if (legacy) break;
    const preview = await readTasksQueryCached(deviceId, projectId, previewParams);
    if (validLegacyPaneQuery(preview)) {
      legacy = { cached: preview, params: previewParams };
      break;
    }
    const scopedAliases = subs.map((sub) => legacyPaneQueryParams(sub, previewParams)).filter(Boolean).slice(0, remaining);
    remaining -= scopedAliases.length;
    legacy = await readLegacyPaneQueries(deviceId, projectId, scopedAliases);
  }
  // A journal publication may have arrived while a legacy read was waiting.
  const current = await readTasksQueryCached(deviceId, projectId, params);
  return current ? { cached: current, params } : legacy;
}

export function mountTasksPane(host, options) {
  const notifyError = spaceErrorNotice();
  const state = {
    ...options,
    unscoped: [], // the whole list before a workspace's live roster narrows it
    unscopedShown: [], // the active filter-addressed projection before that roster narrows it
    all: [], // the project's whole list, which the filter menus are built from
    shown: [], // cached query rows in this workspace, before the local search pass
    visibleCount: TASK_PAGE_SIZE,
    dashboardTab: DEFAULT_DASHBOARD_TAB,
    columns: [],
    filters: NO_FILTERS,
    term: "",
    disposed: false,
    picker: null,
    composer: null,
    focusTask: null,
    // When the bridge was asked for each list this pane can paint from
    // (#119, #129).
    queryAsked: 0,
    wholeAsked: 0,
    userSession: null, // the bridge's, from the device's cache
    reviewSupport: {},
    reviewFacts: new Map(),
    askedOnly: false, // the device's cached Needs you rule (#144)
  };
  const searching = () => Boolean(state.term.trim()) || narrowsTheRead(state.filters);
  const selectors = () => queryFilters(state.filters);
  const v2FilterList = () => deviceSession(state.deviceId)?.taskListV2?.() === true
    && narrowsTheRead(state.filters) && !state.term.trim();
  const scope = state.workspaceId ? `workspace:${state.workspaceId}` : state.projectKey || "project";
  const uiScope = { deviceId: state.deviceId, entityId: state.projectId, view: `tasks:${scope}` };
  const uiSnapshot = () => ({
    term: state.term,
    filters: state.filters,
    dashboardTab: state.dashboardTab,
    visibleCount: state.visibleCount,
  });
  let uiRecord;
  const saveUi = () => { if (uiRecord) void uiRecord.write(uiSnapshot()); };

  // ---- what the feed knows about this project's agents ---------------------

  const groups = () => assignableAgents(state.feed(), state.projectKey);
  const labelsOfAgents = () => agentLabels(groups());
  /** What every row on this tab names an actor from: the project's agents, and
   *  the project itself, whose name and badge its own agent has (#63). */
  const reading = (agentGroups = groups()) => ({
    agentGroups, agentLabels: agentLabels(agentGroups),
    projectName: projectName(state.feed(), state.projectKey),
    projectBadge: projectBadgeAt(state.feed(), state.projectKey),
  });
  const nameActor = (actor) => actorName(actor, reading());

  /**
   * Which tasks this tab is about.
   *
   * The project's own Tasks tab is about all of them and passes nothing. A
   * workspace's tab (#29) passes the agents standing in it, and the narrowing
   * is done HERE rather than on the wire: `tasks.list` takes one assignee and
   * a workspace has several, so one pass over the list the tab already holds
   * answers for every agent at once.
   */
  const kept = (tasks) => (state.only ? (tasks || []).filter((task) => state.only(task)) : tasks || []);
  const rescope = () => {
    state.all = kept(state.unscoped);
    state.shown = kept(state.unscopedShown);
  };
  const subtasks = createSubtaskPaneFeed({
    deviceId: state.deviceId, onChange: () => paint(),
  });
  const later = createLaterView({
    deviceId: state.deviceId, projectId: state.projectId, call: (...args) => state.callRpc(...args),
    support: () => subtasks.support(), narrowed: Boolean(state.only), onChange: () => paint(),
  });
  const previewQuery = () => {
    state.unscopedShown = filterTasks(state.unscoped, selectors());
    rescope();
    syncTaskDetails();
  };

  /** Where one task opens. The project's tab opens the tracker's own page;
   *  a workspace's opens the same page INSIDE the workspace, because leaving
   *  the workspace to read a task is leaving the agents holding it. */
  const routeOf = (task) =>
    state.taskRoute
      ? state.taskRoute(task)
      : { name: "trackerTask", projectId: state.projectId, deviceId: state.deviceId, taskId: task.id };

  const hrefOf = (task) => hashFromRoute(routeOf(task));

  /** What the tab does when a read fails because the wire went away rather
   *  than because the bridge said no: keeps the list that is already on screen,
   *  marks when it was read, and reads again when the machine is back. */
  const reads = createReadRetry({
    host,
    watch: deviceWatch(state.deviceId),
    retry: () => void refresh(),
    hasContent: () => state.shown.length > 0 || state.all.length > 0,
  });

  // ---- painting ------------------------------------------------------------

  // The header and filters are mounted once and keep the same DOM
  // nodes for the life of the pane; only the body below them is ever repainted
  // (#43). Nothing that follows can take the reader's focus, their caret or
  // the menu they have open, because nothing that follows touches a control.
  const chrome = mountTasksChrome(host, {
    scopeLink: state.scopeLink || null,
    menuAddressOf: (name) => uiAddress({ ...uiScope, kind: "menu", sub: name }),
    onNew: () => fileTask(),
    onSearch: (term) => {
      const needBodies = v2FilterList() && Boolean(term.trim());
      state.term = term;
      state.visibleCount = TASK_PAGE_SIZE;
      saveUi();
      if (needBodies) refreshLegacyList();
    },
    onFilter: (name, chosen) => {
      if (name === "status") {
        const [status = ""] = chosenOf(chosen);
        state.filters = { ...state.filters, state: status === "open" ? "open" : "", status: status === "open" ? "" : status };
      } else {
        state.filters = { ...state.filters, [name]: chosen };
      }
      state.visibleCount = TASK_PAGE_SIZE;
      saveUi();
    },
    onClear: () => {
      state.filters = NO_FILTERS;
      state.term = "";
      state.visibleCount = TASK_PAGE_SIZE;
      saveUi();
    },
  });
  const remoteChoices = createTaskPaneChoiceReads({
    scope: { deviceId: state.deviceId, projectId: state.projectId }, host,
    callRpc: state.callRpc, capabilities: () => bridgeCapabilities(state.deviceId)?.tasks,
    sessionOf: () => deviceSession(state.deviceId),
    enabled: () => !state.only,
    active: () => !state.disposed,
    onChange: () => paint(),
    onError: (error) => notifyError("Could not read task filter choices", messageOf(error)),
  });

  const releaseProgressPulse = syncTaskProgressPulse(chrome.body);

  const pendingCreate = host.ownerDocument.createElement("div");
  pendingCreate.hidden = true;
  pendingCreate.innerHTML = `<div data-task-secret-create-row></div>${taskSecretFormStatusHtml}`;
  chrome.composeSlot.after(pendingCreate);
  const pendingCreateRow = pendingCreate.querySelector("[data-task-secret-create-row]");
  const createSecrets = mountTaskSecretForm({
    deviceId: state.deviceId, projectId: state.projectId, target: "new_body", call: state.callRpc,
    eligible: () => Boolean(state.composer?.isOpen()),
    createList: (task) => ({
      columns: state.columns,
      query: filterTasks([task], selectors()).length ? queryParams() : null,
    }),
    onAccepted: async (answer, attempt, current) => {
      state.focusTask = answer.task.id;
      void refresh();
      await clearAcceptedFilingDraft(state, attempt, current);
    },
    onChange: syncPendingFiling,
  });

  function syncPendingFiling() {
    const attempt = createSecrets.pending();
    pendingCreate.hidden = !attempt;
    const html = pendingTaskCreateHtml(attempt);
    if (pendingCreateRow.dataset.paint !== html) {
      pendingCreateRow.innerHTML = html;
      pendingCreateRow.dataset.paint = html;
    }
    createSecrets.wireStatus(pendingCreate);
    state.composer?.syncSecrets?.();
  }

  // ---- alerts (#425) -------------------------------------------------------

  const alertsOf = (task) => alertsAt(state.deviceId, "task", task.id);
  /** Null on a bridge without alerts, where the older reasons still place tasks. */
  const alertPlacement = () => (keepsAlerts(state.deviceId) ? alertsOf : null);
  const needsYouRows = createNeedsYouRows({ deviceId: state.deviceId, nameOf: (agentId) => labelsOfAgents()[agentId] });
  const paintForDevice = (deviceId) => { if (deviceId === state.deviceId) paint(); };
  const alertWatchers = [onAlertsChanged(paintForDevice), onAlertDraftsChanged(paintForDevice)];
  const unwatchAlerts = () => alertWatchers.forEach((unwatch) => unwatch());

  const paintContext = () => ({
    columns: state.columns,
    reviewSupport: state.reviewSupport,
    reviewFacts: state.reviewFacts,
    unreadOf: unreadCounter(),
    alertsOf,
    needsYouRows: keepsAlerts(state.deviceId) ? needsYouRows : null,
    deviceId: state.deviceId,
    projectId: state.projectId,
    agentModels: agentModelsFromFeed(state.feed(), state.projectKey),
    workspaces: (state.feed()?.workspaces || []).filter((workspace) => workspace.projectKey === state.projectKey),
    ...reading(),
    href: hrefOf,
    later,
    dashboardTab: state.dashboardTab,
    doneSinceLeft: carriesDoneSinceLeft(),
    onDashboardTab: (id) => {
      if (!dashboardTabIds.includes(id) || state.dashboardTab === id) return;
      state.dashboardTab = id;
      saveUi();
    },
  });

  /** Whether this device's bridge carries `done_at` and the user's session.
   *  Answered by the cache, not the greeting (#104 review): only a bridge that
   *  carries it sends the session this device holds, and a list from one that
   *  does not drops it (`writeListedUserSession`), so a cold or offline start
   *  paints the Done it will keep. */
  function carriesDoneSinceLeft() {
    return state.userSession !== null;
  }

  let details;
  let familyDetails;
  let activity;
  const paintedUnread = new Map();
  const unreadDisplay = createTaskUnreadDisplayOwner({
    scope: { deviceId: state.deviceId, projectId: state.projectId }, consumer: "tasks-pane",
    active: () => !state.disposed, sessionOf: () => deviceSession(state.deviceId), onChange: () => paint(),
  });
  async function hydrateUnreadTasks() {
    try { await unreadDisplay.updateTasks(state.shown); }
    catch (error) { if (!error.superseded) reportReadFailure(error.cause ?? error); }
  }
  /** Each watched task's unread, as the bubble on its search result or dashboard
   *  line says it (#104): off the cached timeline while it is current, and
   *  the list's own count otherwise (core/taskUnread.js). */
  function unreadCounter() {
    const detailById = details?.read() || new Map();
    return (task) => {
      const detail = detailById.get(task.id) || null;
      const total = unreadDisplay.preview(task, detail);
      paintedUnread.set(task.id, { task, detail, total });
      return total;
    };
  }
  function rememberPaintedUnread() {
    for (const element of chrome.body.querySelectorAll("[data-task]")) {
      if (element.closest("[hidden]")) continue;
      const selected = paintedUnread.get(element.dataset.task);
      if (selected) unreadDisplay.rendered(selected.task, selected.detail, selected.total, state.displayAddress);
    }
  }
  function rememberDashboardUnread(rows) {
    const detailById = dashboardDetails();
    for (const row of rows) {
      for (const { task, total } of row.unreadSources || []) {
        unreadDisplay.rendered(task, detailById.get(task.id) || null, total, state.displayAddress);
      }
    }
  }

  function syncTaskDetails() {
    void details?.updateTasks(state.shown);
    const selected = new Set(state.shown.map((task) => task.id));
    // Filtering changes placement. The row still accounts for the same
    // family as its task page, including cached read marks outside the filter.
    const outside = !searching()
      ? state.unscoped.filter((task) => task.watched === true && !selected.has(task.id))
      : [];
    void familyDetails?.updateTasks(outside);
  }

  const dashboardDetails = () => new Map([...familyDetails.read(), ...details.read()]);

  function dashboardEntries() {
    const detailById = dashboardDetails();
    return dashboardSections(state.shown, {
      feed: state.feed(), projectKey: state.projectKey, detailById,
      activityByAgent: activity?.read(),
      doneCutoffMs: carriesDoneSinceLeft() ? doneSinceCutoff(state.userSession) : null,
      sessionStartedMs: carriesDoneSinceLeft() ? doneSessionStart(state.userSession) : null,
      askedOnly: state.askedOnly, reviewSupport: state.reviewSupport,
      alertsOf: alertPlacement(),
      alerts: keepsAlerts(state.deviceId)
        ? needsYouAlerts(state.deviceId, { projectId: state.projectId, workspaceId: options.workspaceId }) : null,
      columns: state.columns, subtaskSupport: subtasks.support(), projectTasks: state.unscoped,
      unreadOf: (task) => unreadDisplay.preview(task, detailById.get(task.id) || null),
    });
  }

  function paintDashboard(context) {
    const sections = dashboardEntries();
    paintTaskDashboard(chrome.body, sections, context);
    const visible = !chrome.body.closest("[hidden]");
    if (visible) rememberDashboardUnread(sections[context.dashboardTab]);
    const asks = visible && context.dashboardTab === DEFAULT_DASHBOARD_TAB
      ? sections.needsYou.flatMap((row) => row.childAttention || []) : [];
    details.setDetailDemand(asks.filter((ask) => ask.hasRequest).map((ask) => ask.task.id));
  }

  function paintResults(context) {
    details.setDetailDemand([]);
    const results = searchResults(state.shown, state.filters, state.term);
    context.paging = {
      total: results.length,
      more: () => {
        state.visibleCount += TASK_PAGE_SIZE;
        saveUi();
      },
    };
    paintTaskRows(chrome.body, results.slice(0, state.visibleCount), context, wireRow);
  }

  function menuOptions() {
    const agents = groups();
    const options = remoteChoices.options(filterOptions(state.all, state.columns, nameActor, agents),
      filterOptions([], state.columns, nameActor, agents), state.filters, nameActor);
    if (subtasks.support().subtasks && !options.statuses.some(({ value }) => value === "later")) {
      options.statuses.push({ value: "later", label: "Later" });
    }
    return options;
  }

  const snoozes = createSnoozeClock(() => paint());

  const paint = () => {
    if (state.disposed) return;
    snoozes.follow([...state.shown, ...state.unscoped]);
    chrome.update({ term: state.term, searching: searching(), filters: state.filters, options: menuOptions() });
    remoteChoices.paintContinuation();
    // Keep the previous task frame until its next rows' retained display
    // notes are ready. Independent metadata paints may finish first.
    if (unreadDisplay.hydrating()) return;
    paintedUnread.clear();
    if (searching()) paintResults(paintContext());
    else paintDashboard(paintContext());
    rememberPaintedUnread();
    focusPendingTask();
  };

  const view = host.closest("#view");
  const revealFeedPaint = new MutationObserver(() => {
    if (!view.hasAttribute("inert")) paintFeed();
  });

  function paintFeed() {
    if (view?.hasAttribute("inert")) {
      revealFeedPaint.observe(view, { attributes: true, attributeFilter: ["inert"] });
      return;
    }
    revealFeedPaint.disconnect();
    paint();
  }

  let appliedFilters = JSON.stringify(NO_FILTERS);
  uiRecord = watchUiState(uiAddress({ ...uiScope, kind: "filters" }), (saved) => {
    // Retired layout records included implicit filters, such as the old
    // List's open state. Treat those as a first visit to the dashboard.
    if (state.disposed || !saved || saved.view) return;
    state.filters = { ...NO_FILTERS, ...saved.filters };
    state.term = typeof saved.term === "string" ? saved.term : "";
    state.dashboardTab = dashboardTabIds.includes(saved.dashboardTab) ? saved.dashboardTab : DEFAULT_DASHBOARD_TAB;
    state.visibleCount = Number(saved.visibleCount) || TASK_PAGE_SIZE;
    // Term, paging and tab changes reuse the current projection. Even a
    // filtered cache record can be newer than the whole project catalogue.
    const next = JSON.stringify(state.filters);
    if (next === appliedFilters) return paint();
    appliedFilters = next;
    // Initial restore precedes the first cache read and scope registration.
    if (watchedQueryIdentity === null) return;
    previewQuery();
    void hydrateUnreadTasks().finally(paint);
    paint();
    watchQuery();
    refreshLegacyList();
  });

  function focusPendingTask() {
    if (!state.focusTask) return;
    // A hidden filing may surface much later, while the reader is searching.
    if (host.ownerDocument.activeElement?.closest(".task-head, .task-filters")) {
      state.focusTask = null;
      return;
    }
    const taskId = state.focusTask;
    const focused = searching() ? focusRow(taskId) : focusDashboardRow(taskId);
    if (focused) state.focusTask = null;
  }

  /** The active wire read has its own cache record. It is separate from the
   *  project's whole list so a filtered answer can never empty the menus. */
  const queryParams = () => taskListCacheParams(taskListParams(state.projectId, selectors(), state.columns));
  const scopedQueryOwnsList = () => {
    const { project_id: _projectId, ...selected } = queryParams();
    return scopedSyncOwns(state.deviceId, projectSyncScope(state.projectId, selected));
  };
  let releaseSyncQuery = null;
  let watchedQueryIdentity = null;
  let queryUnsubscribe = null;
  let querySerial = 0;
  let queryLoaded = false;

  /** Whether the whole list was asked for no earlier than the filtered answer.
   *  The pass behind this tab (core/cacheSync.js) pulls only the whole list, so
   *  after a gap no push described, it is the newer news about these same
   *  tasks and the filters are applied to it locally, as before the first
   *  answer (#119). By when each was asked, not when each landed: that pass's
   *  read is large, and one asked before this tab's small one can land after
   *  it still the older news (#129). */
  const wholeListIsNewer = () => state.wholeAsked >= state.queryAsked;

  const currentQuery = (serial) => !state.disposed && serial === querySerial;

  function legacyVisibilityQueries(params, selectedStatus, selectedVisibility) {
    if (params.state) return [];
    if (selectedStatus === "closed") {
      const { status: _status, ...rest } = params;
      return [{ ...rest, state: "closed" }];
    }
    if (selectedStatus === "done" && !params.status) {
      return [{ ...params, status: "done" }, { ...params, state: "open", status: "done" }];
    }
    if (selectedVisibility) return [{ ...params, state: selectedVisibility }];
    return params.status ? [{ ...params, state: "open" }] : [];
  }

  async function readPaneQuery(params, selectedStatus, selectedVisibility) {
    const { deviceId, projectId } = state;
    const previews = legacyVisibilityQueries(params, selectedStatus, selectedVisibility).map(taskListCacheParams);
    return readCachedPaneQuery(deviceId, projectId, params, previews);
  }

  async function paintFromQuery(params, serial = querySerial) {
    const { status, state: visibility } = state.filters;
    const accepts = () => currentQuery(serial) && status === state.filters.status && visibility === state.filters.state;
    const query = await readPaneQuery(params, status, visibility);
    if (!accepts() || !query) return;
    const { cached, params: cachedParams } = query;
    const record = cached.value;
    queryLoaded = true;
    state.queryAsked = listAskedAt(cached);
    state.unscopedShown = wholeListIsNewer()
      ? filterTasks(state.unscoped, selectors())
      : sortTasks(filterQueryRows(record.tasks));
    state.shown = kept(state.unscopedShown);
    state.displayAddress = wholeListIsNewer() ? tasksAddress(state.deviceId, state.projectId)
      : tasksQueryAddress(state.deviceId, state.projectId, cachedParams);
    await hydrateUnreadTasks();
    if (!accepts()) return;
    // On a cold device the background whole-list pass may not have landed
    // yet. Until it does, this cache record is still the only cache-derived
    // source from which the menus can be built.
    if (!state.unscoped.length) {
      state.unscoped = state.unscopedShown;
      state.all = kept(state.unscoped);
    }
    syncTaskDetails();
    reads.succeeded();
    paint();
  }

  function filterQueryRows(tasks) {
    const { state: visibility, status } = selectors();
    return visibility || status ? filterTasks(tasks, { state: visibility, status }) : tasks;
  }

  function watchQuery() {
    const params = queryParams();
    const identity = JSON.stringify(params);
    if (identity === watchedQueryIdentity) {
      // A filter change can need the cached query again while an earlier
      // unread-display hydration is still waiting to establish its catalogue.
      void paintFromQuery(params);
      return;
    }
    const { project_id: _projectId, ...selected } = params;
    const previousRelease = releaseSyncQuery;
    releaseSyncQuery = registerScopedSync({ deviceId: state.deviceId, projectId: state.projectId,
      scope: projectSyncScope(state.projectId, selected), queryParams: params });
    watchedQueryIdentity = identity;
    previousRelease?.();
    queryUnsubscribe?.();
    querySerial += 1;
    queryLoaded = false;
    const serial = querySerial;
    const address = tasksQueryAddress(state.deviceId, state.projectId, params);
    queryUnsubscribe = subscribeCache({ ...address, sub: undefined }, (changed) => {
      const previews = legacyVisibilityQueries(params, state.filters.status, state.filters.state).map(taskListCacheParams);
      if (!changed.sub || changed.sub === address.sub || legacyPaneQueryParams(changed.sub, params)
          || previews.some((preview) => changed.sub === JSON.stringify(preview) || legacyPaneQueryParams(changed.sub, preview))) {
        void paintFromQuery(params, serial);
      }
    });
    void paintFromQuery(params, serial);
  }

  // ---- reading -------------------------------------------------------------

  /** What the cache holds, painted before anything is asked. A project never
   *  opened on this device holds nothing, and the tab simply waits. */
  let startupReady;
  let catalogueRead = 0;
  async function paintFromCache() {
    const serial = ++catalogueRead;
    const [cached] = await Promise.all([readTasksCached(state.deviceId, state.projectId), startupReady]);
    if (state.disposed || serial !== catalogueRead || !cached) return;
    const { at, value: record } = cached;
    state.unscoped = sortTasks(record.tasks);
    state.all = kept(state.unscoped);
    state.wholeAsked = listAskedAt(cached);
    if (!queryLoaded || wholeListIsNewer()) {
      state.unscopedShown = filterTasks(state.unscoped, selectors());
      state.shown = kept(state.unscopedShown);
      state.displayAddress = tasksAddress(state.deviceId, state.projectId);
    }
    await hydrateUnreadTasks();
    if (state.disposed || serial !== catalogueRead) return;
    syncTaskDetails();
    reads.seen(at); // this list is as old as the cache's stamp, not as old as now
    paint();
  }

  let columnsReadSerial = 0;
  async function paintColumnsFromCache(refreshQuery = true) {
    const serial = ++columnsReadSerial;
    const columns = await readProjectColumns(state.deviceId, state.projectId);
    if (state.disposed || serial !== columnsReadSerial) return;
    const priorQuery = JSON.stringify(queryParams());
    state.columns = columns || [];
    if (priorQuery !== JSON.stringify(queryParams())) {
      watchQuery();
      if (refreshQuery) refreshLegacyList();
    }
    paint();
  }
  const wholeListWatcher = subscribeCache(tasksAddress(state.deviceId, state.projectId), () => {
    void paintFromCache();
    void paintColumnsFromCache();
  });
  const columnsWatcher = subscribeCache(projectColumnsAddress(state.deviceId, state.projectId), () => {
    void paintColumnsFromCache();
  });

  async function paintUserSession() {
    const session = await readUserSession(state.deviceId);
    if (state.disposed) return;
    state.userSession = session;
    if (!searching()) paint();
  }
  const userSessionWatcher = subscribeCache(userSessionAddress(state.deviceId), () => {
    void paintUserSession();
  });

  /** Which Needs you rule this machine's tasks are read by. Read before the
   *  first paint, so a cold open draws the Needs you it will keep. */
  async function readRule() {
    const askedOnly = await readNeedsYouRule(state.deviceId);
    if (state.disposed || askedOnly === state.askedOnly) return false;
    state.askedOnly = askedOnly;
    return true;
  }
  const ruleWatcher = subscribeCache(needsYouRuleAddress(state.deviceId), () => {
    void readRule().then((changed) => changed && paint());
  });
  let reviewFactsSerial = 0;
  async function readReviewFacts() {
    const serial = ++reviewFactsSerial;
    const session = deviceSession(state.deviceId);
    const support = await readReviewSupport(state.deviceId);
    const facts = await readReviewRowFacts(state.deviceId, state.projectId, support);
    if (state.disposed || serial !== reviewFactsSerial || session !== deviceSession(state.deviceId)) return;
    state.reviewSupport = support;
    state.reviewFacts = facts;
  }
  const reviewFactsWatcher = subscribeCache(reviewRowsAddress(state.deviceId, state.projectId), () => {
    void readReviewFacts().then(paint);
  });
  const reviewSupportWatcher = subscribeCache(reviewSupportAddress(state.deviceId), () => {
    void readReviewFacts().then(paint);
  });


  details = createTrackerTaskDetailsFeed({
    deviceId: state.deviceId,
    projectId: state.projectId,
    callRpc: state.callRpc,
    onChange: () => paint(),
  });
  familyDetails = createTrackerTaskDetailsFeed({ deviceId: state.deviceId, projectId: state.projectId, onChange: paint });
  activity = createTrackerAgentActivityFeed({ deviceId: state.deviceId, onChange: paintFeed });
  void activity.updateFeed(state.feed(), state.projectKey);
  // The Dashboard's activity line reads each reference as its words, off the
  // shared index, which can learn a name after the line is drawn.
  const referencesWatcher = subscribeReferenceIndex(() => paint());

  /** Read the list again. A busy project pushes every flush, so a read asked
   *  for while one is out waits for it and runs once after it (#119): every
   *  answer lands, and a push is never answered by a read begun before it. */
  let listReads = null;
  function refresh() {
    listReads ||= trailingRead(readList, { generationOf: () => deviceSession(state.deviceId) });
    return listReads();
  }

  function reportReadFailure(error) {
    if (state.disposed) return;
    // A lost wire keeps the cached frame; other failures use the pane's
    // existing task-read notice.
    if (reads.failed(error)) return;
    notifyError("Could not read this project's tasks", messageOf(error));
  }

  async function readList() {
    if (state.disposed) return;
    void remoteChoices.ensure();
    const filters = selectors();
    const selection = JSON.stringify(filters), serial = querySerial;
    const stillSelected = () => querySerial === serial && JSON.stringify(selectors()) === selection;
    try {
      const params = taskListParams(state.projectId, filters, state.columns);
      const { project_id: _projectId, ...selected } = params;
      const scope = projectSyncScope(state.projectId, selected);
      const summary = v2FilterList();
      if (!summary && scopedSyncOwns(state.deviceId, scope)) {
        await wakeScopedSync(state.deviceId, (tracked) => JSON.stringify(tracked) === JSON.stringify(scope));
        return;
      }
      if (summary || pagesTasks(state.deviceId)) await readListPages(params, filters, stillSelected, summary);
      else await readWholeList(params, filters, stillSelected);
    } catch (error) {
      reportReadFailure(error);
    }
  }

  async function readWholeList(params, filters, stillSelected) {
    const session = deviceSession(state.deviceId);
    const cachedParams = taskListCacheParams(params);
    const { project_id: _projectId, ...selected } = params;
    const scope = projectSyncScope(state.projectId, selected);
    const current = () => !state.disposed && stillSelected() && deviceSession(state.deviceId) === session
      && !scopedSyncOwns(state.deviceId, scope);
    const contentRead = await captureTaskContentRead(tasksQueryAddress(state.deviceId, state.projectId, cachedParams), { revalidate: "full" });
    // One response can update two replicas; each full-body proof needs its
    // own canonical baseline captured before that same request is dispatched.
    const wholeRead = narrowsTheRead(filters) ? null
      : await captureTaskContentRead(tasksAddress(state.deviceId, state.projectId), { revalidate: "full" });
    if (!current()) return;
    const answer = await state.callRpc("tasks.list", params);
    if (!current()) return;
    const observed = (answer?.tasks || []).map((task) => observeTaskContent(task, { contentRead, coverage: "full" }));
    const record = tasksRecord(observed, state.columns, contentRead.readOrder);
    // The fetch is a writer only. The matching cache announcement above is
    // what re-reads this record and repaints the pane.
    const entries = [{ address: tasksQueryAddress(state.deviceId, state.projectId, cachedParams), record, contentRead }];
    // Both absence proofs see the same pre-publication scope. Removing a row
    // from one replica must not retire the sibling response's captured ticket.
    if (wholeRead) {
      const whole = (answer?.tasks || []).map((task) => observeTaskContent(task, { contentRead: wholeRead, coverage: "full" }));
      entries.push({ address: tasksAddress(state.deviceId, state.projectId),
        record: tasksRecord(whole, state.columns, wholeRead.readOrder), contentRead: wholeRead });
    }
    await writeTaskListRecords(state.deviceId, state.projectId, entries, { accept: current });
    await writeListedUserSession(state.deviceId, answer);
  }

  /** The same read a page at a time, from a bridge that pages it (#85). Each
   *  page is laid over the records the whole answer would have replaced, for
   *  the numbers it answers for, and the pane repaints from each. A walk
   *  belongs to the session it began on: once the device reconnects, a page
   *  that session asked for is neither written nor followed, and the new
   *  session's read (#119) walks the list again. */
  async function readListPages(params, filters, stillSelected, summary) {
    const { deviceId, projectId } = state;
    const cachedParams = taskListCacheParams(params);
    const session = deviceSession(deviceId);
    const { project_id: _projectId, ...selected } = params;
    const scope = projectSyncScope(projectId, selected);
    const addresses = [tasksQueryAddress(deviceId, projectId, cachedParams)];
    if (!narrowsTheRead(filters)) addresses.push(tasksAddress(deviceId, projectId));
    await pullTaskPages({
      ask: (asked) => state.callRpc("tasks.list", summary ? { ...asked, summary: true } : asked),
      deviceId,
      projectId,
      params,
      active: () => !state.disposed && stillSelected() && deviceSession(deviceId) === session
        && (summary ? v2FilterList() : !scopedSyncOwns(deviceId, scope)),
      fold: async (stretch, page) => {
        const committed = await Promise.all([
          ...addresses.map((address) => foldTasksPage(address, stretch, () => state.columns)),
          writeListedUserSession(deviceId, page),
        ]);
        return committed.slice(0, addresses.length).every(Boolean);
      },
    });
  }

  function openPicker(taskId) {
    const task = state.shown.find((candidate) => candidate.id === taskId);
    if (!task) return;
    state.picker = openAssigneePicker({
      deviceId: state.deviceId,
      projectId: state.projectId,
      task,
      options: assigneeOptions(groups()),
      current: selectedOptionId(task.assignee),
      catalog: state.catalog(),
      callRpc: state.callRpc,
      onAssigned: (answer) => {
        // Assignment responses can omit the timeline. Read it after the
        // mutation rather than treating its new task version as a full detail.
        details.refresh(taskId, answer?.task);
        void refresh();
      },
    });
    void state.refreshCatalog?.().then((catalog) => state.picker?.setCatalog(catalog));
  }

  /** The task was filed and the assignee was not. Said after the fact rather
   *  than in the form, because the filing SUCCEEDED — keeping the form up
   *  would invite a second one — and said persistently, because the reader
   *  believes an agent is working and none is. */
  const sayTheAssigneeWasDropped = (task) =>
    notifyError(
      `Filed #${task?.number ?? ""} — but nobody was assigned`,
      "The Build on this machine cannot assign a task as it is filed, so it was created unassigned and nothing was started. Assign it from the task page.",
    );

  /** The task was filed and the files were not (#57). The same shape of
   *  silence and the same answer: the screenshot was usually the reason for
   *  filing, so "it is not there" is worth a sentence rather than a discovery. */
  const sayTheFilesWereDropped = (task, count) =>
    notifyError(
      `Filed #${task?.number ?? ""} — but ${count === 1 ? "the file" : `the ${count} files`} did not go with it`,
      "The Build on this machine cannot carry files on a task, so it was filed without them. Nothing was lost on your side — attach them to a comment once this machine can take them.",
    );

  /**
   * A freshly filed task, on screen before the read that confirms it.
   *
   * The list is keyed (core/trackerTasksBody.js), so this is one row inserted
   * rather than a repaint — which is the whole point of filing in place: you
   * see the thing you just wrote appear in the list you wrote it against. The
   * refresh behind it replaces this record with the bridge's own.
   */
  function showTheNewTask(task) {
    if (!task || state.disposed) return;
    return wrapTaskMutationCall(state.deviceId, "tasks.create", () => cacheNewTask(task));
  }

  async function cacheNewTask(task) {
    task = retireTaskContent(task, "full");
    const filedAs = await nextTaskRead();
    const summaryWrite = writeSummaryTask({ deviceId: state.deviceId, projectId: state.projectId }, task,
      filedAs, { fullTask: true });
    const held = kept([task]);
    if (!held.length) return summaryWrite; // a workspace's tab may not be about this task
    const catalogue = sortTasks([...state.unscoped.filter((one) => one.id !== task.id), task]);
    const query = sortTasks([...state.unscopedShown.filter((one) => one.id !== task.id), task]);
    state.focusTask = task.id;
    await Promise.all([
      summaryWrite,
      writeTasksRecord(state.deviceId, state.projectId, tasksRecord(catalogue, state.columns, filedAs)),
      writeTasksQueryRecord(state.deviceId, state.projectId, queryParams(), tasksRecord(query, state.columns, filedAs)),
    ]);
  }

  /** Put the keyboard on a row by the task it is about — by a scan rather
   *  than a selector, because an id is data and a selector is a language. */
  const focusRow = (taskId) => {
    for (const row of host.querySelectorAll(".task-row")) {
      if (row.dataset.task === taskId) {
        row.querySelector(".task-row-open")?.focus();
        return true;
      }
    }
    return false;
  };

  const focusDashboardRow = (taskId) => {
    for (const row of host.querySelectorAll(".task-dashboard-row")) {
      if (row.dataset.task === taskId) {
        row.querySelector(".task-dashboard-link")?.focus();
        return true;
      }
    }
    return false;
  };

  /**
   * Open the composer in place (#57).
   *
   * In the slot between the bar and the rows, not over them: a task is filed
   * ABOUT the list it is filed into, and a dialog that covers the list takes
   * away the one thing you were looking at while you wrote. A second press on
   * New task puts the focus back in the open one rather than opening another.
   */
  function fileTask() {
    if (state.composer?.isOpen()) {
      chrome.composeSlot.querySelector(".task-compose-title")?.focus();
      return;
    }
    state.composer = openTaskComposer(chrome.composeSlot, {
      projectId: state.projectId,
      deviceId: state.deviceId,
      projectName: state.projectName,
      columns: state.columns,
      labels: labelsOf(state.all),
      options: assigneeOptions(groups()),
      callRpc: state.callRpc,
      secretForm: createSecrets,
      onFiled: (answer, outcome) => {
        if (!outcome?.secretWrite) void showTheNewTask(answer?.task);
        void refresh();
        if (outcome?.assigneeWentNowhere) sayTheAssigneeWasDropped(answer?.task);
        if (outcome?.attachmentsWentNowhere) sayTheFilesWereDropped(answer?.task, outcome.attachmentCount);
      },
      onClosed: ({ filed }) => {
        state.composer = null;
        // Back where the reader was: on the row they just made, or on the
        // press that opened the form. Never nowhere, which is what closing a
        // focused subtree does if nobody says otherwise.
        if (!filed) host.querySelector("[data-task-new]")?.focus();
      },
    });
    state.composer.syncSecrets?.();
  }

  // ---- wiring --------------------------------------------------------------

  // Once per element that had to be MADE. patchList keeps a row that is still
  // there, so a handler attached here survives every later paint; a handler
  // attached on a patch is a handler attached twice.

  /** Delegate from the retained row: gaining or losing an agent link changes
   *  the button's surrounding markup, so a patch can replace the button. */
  function wireRow(element) {
    element.onclick = (event) => {
      const assign = pressedIn(element, event, "[data-task-assign]");
      if (assign) openPicker(assign.dataset.taskAssign);
    };
  }

  // ---- lifecycle -----------------------------------------------------------

  startupReady = Promise.all([uiRecord.ready, readRule(), readReviewFacts(), subtasks.ready,
    loadAlerts([state.deviceId]), loadAlertDrafts([state.deviceId])]);
  // Start the complete cached catalogue read while the view restores its
  // settings. Paint it only once the settings that classify it are ready.
  const firstCatalogue = paintFromCache();
  void startupReady.then(() => {
    if (state.disposed) return;
    paint();
    watchQuery();
    void paintUserSession();
    void Promise.all([firstCatalogue, paintColumnsFromCache(false)]).then(refreshLegacyList);
  });
  function refreshLegacyList() {
    if (state.disposed) return;
    if (v2FilterList() || !scopedQueryOwnsList()) void refresh();
    else void remoteChoices.ensure();
  }
  // Durable queries recover through cache sync and check their heads every
  // 30 seconds. The mounted watcher still refreshes choices and legacy lists.
  const watcher = watchChanges({
    // The inbox subscription fans task hints out to all registered queries.
    refresh: () => {
      void remoteChoices.refresh();
      if (!scopedQueryOwnsList() || !tasksPushKinds(state.deviceId).length) void refresh();
    },
    entity: state.projectId,
    deviceId: state.deviceId,
  // Named only where the bridge carries them (core/trackerPush.js): every
  // kind in one subscribe shares that call's fate, and a refused one takes
  // this device's other subscriptions with it.
    kinds: tasksPushKinds(state.deviceId),
    mode: "realtime",
  });

  return {
    /** The feed moved: the agents a picker would offer may have, so the next
     *  paint names them again. Nothing is re-read from the bridge. */
    feedMoved() {
      state.picker?.setOptions?.(assigneeOptions(groups()));
      // The project list's membership comes from its task records. Only a
      // workspace list narrows it again when the agent roster changes.
      if (state.only) {
        rescope();
        syncTaskDetails();
      }
      void activity.updateFeed(state.feed(), state.projectKey);
      paintFeed();
    },
    dispose() {
      state.disposed = true;
      revealFeedPaint.disconnect();
      releaseSyncQuery?.();
      uiRecord.dispose();
      watcher.dispose();
      wholeListWatcher?.();
      columnsWatcher();
      userSessionWatcher?.();
      ruleWatcher?.();
      reviewFactsWatcher();
      reviewSupportWatcher();
      subtasks.dispose();
      later.dispose();
      details.dispose();
      familyDetails.dispose();
      unreadDisplay.dispose();
      snoozes.dispose();
      unwatchAlerts();
      activity.dispose();
      referencesWatcher();
      queryUnsubscribe?.();
      reads.dispose();
      releaseProgressPulse();
      chrome.dispose();
      remoteChoices.dispose();
      state.picker?.close?.();
      state.composer?.close?.();
      createSecrets.dispose();
    },
  };
}
