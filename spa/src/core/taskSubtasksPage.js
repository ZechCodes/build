// The strip and any open sheet share cached child records, including the
// parent's scoped list once it lands and the project's list before it.

import { keepsAlerts, loadAlerts, onAlertsChanged } from "./alertStore.js";
import { countAlerts, hasAlerts } from "./attentionBubble.js";
import { alertingSubtasks, alertsBeneath, subtaskAlertRows } from "./taskSubtaskAlerts.js";
import { readCachedMany, subscribeCache } from "./localCache.js";
import { patchInnerHtml } from "./domPatch.js";
import { messageOf } from "./text.js";
import { patchList } from "./patchList.js";
import { projectSyncScope, registerScopedSync } from "./scopedSyncRegistry.js";
import { tasksAddress, tasksQueryAddress } from "./trackerCache.js";
import { childrenOf, parentIdOf, subtaskProgress } from "./trackerSubtaskProgress.js";
import { readSubtaskSupport, subtaskSupportAddress } from "./taskSubtaskSupport.js";
import { childListParams, createSubtaskActions } from "./taskSubtaskActions.js";
import { createTaskSubtaskAsks } from "./taskSubtaskAsks.js";
import { createSnoozeClock } from "./snoozeClock.js";
import { branchUnreadSources, subtaskBranches, sumUnread } from "./taskSubtaskUnread.js";
import { countsInTotals, taskUnreadCount, unreadBubbleHtml } from "./taskUnread.js";
import { createTrackerTaskDetailsFeed } from "./trackerTaskDetailsFeed.js";
import { askKey, subtaskAskRowHtml } from "./taskSubtaskAskRender.js";
import { isFinished } from "./trackerModel.js";
import { isDoneSubtask, subtaskFilter, subtaskHref, subtaskLists, subtaskRowHtml, subtaskStripHtml } from "./taskSubtaskSectionRender.js";
import { openSubtaskAsksSheet, openSubtaskSheet } from "./taskSubtaskSheet.js";

const PLACE_FAILURES = Object.freeze({
  later: "Could not mark it for later",
  promote: "Could not promote it",
  detach: "Could not detach it",
});
const MAX_STRIP_ASKS = 3;
const NO_PROGRESS = Object.freeze({ total: 0, done: 0 });
const listedTasks = (cached) => (Array.isArray(cached?.value?.tasks) ? cached.value : null);
const asksOpen = (task) => isFinished(task) ? 0 : task?.subtasks?.asks_open || 0;

function listProgress({ open, done, later }) {
  const requiredTotal = open.length + done.length;
  if (requiredTotal) return { total: requiredTotal, done: done.length };
  return { total: later.length, done: later.filter(isDoneSubtask).length };
}

function detailProgress(task) {
  const counts = task?.subtasks;
  const bar = subtaskProgress(task)?.bar;
  const modern = task?.progress?.subtasks;
  if (modern?.total) return modern;
  if (bar) return { total: bar.required, done: bar.done };
  return { total: counts?.later_open || 0, done: 0 };
}

const overflowNotice = (count, visible) => visible ? `+${count} more need you` : `${count} need you`;

function paintStripProgress(progress, count, { total, done }) {
  progress.hidden = count.hidden = total === 0;
  if (progress.max !== total && total) progress.max = total;
  if (progress.value !== done) progress.value = done;
  const accessibleCount = `${done} of ${total} sub-tasks done`;
  if (progress.getAttribute("aria-valuetext") !== accessibleCount) progress.setAttribute("aria-valuetext", accessibleCount);
  const words = `${done}/${total}`;
  if (count.textContent !== words) count.textContent = words;
}

function mountStrip(host, place, open, asksOnly, taskId) {
  host.innerHTML = subtaskStripHtml();
  const strip = host.firstElementChild;
  const progress = strip.querySelector("progress");
  const count = strip.querySelector(".task-progress-count");
  const badge = strip.querySelector("[data-subtasks-unread]");
  const more = strip.querySelector("[data-subtasks-more]");
  const list = strip.querySelector("[data-subtask-strip-asks]");
  const show = strip.querySelector("[data-subtasks-show]");
  show.onclick = () => open(show);

  return (reading, asks, unread, alerts) => {
    const waiting = unread > 0 || hasAlerts(alerts);
    strip.hidden = !reading.total && !asks.length && !waiting;
    paintStripProgress(progress, count, reading);
    patchInnerHtml(badge, unreadBubbleHtml(unread, { showUnit: true, description: "in sub-tasks", alerts, key: `strip:${place.deviceId}:${taskId}` }));
    show.hidden = asksOnly && asks.length <= MAX_STRIP_ASKS;
    const shown = asks.slice(0, MAX_STRIP_ASKS);
    const extra = asks.length - shown.length;
    const notice = extra > 0 ? overflowNotice(extra, shown.length) : "";
    more.hidden = extra <= 0;
    if (more.textContent !== notice) more.textContent = notice;
    patchList(list, shown, {
      keyOf: askKey,
      render: (ask) => subtaskAskRowHtml(ask, (task) => subtaskHref(place, task.id)),
    });
    list.hidden = !shown.length;
  };
}

function readSubtaskUnread(branches, details) {
  const unreadOf = (task) => taskUnreadCount(task, details.get(task.id));
  const unreadByChild = new Map();
  const nested = { open: [], done: [], closed: [], later: [] };
  let total = 0;
  for (const [id, branch] of branches) {
    const child = branch[0];
    const sources = branchUnreadSources(branch, unreadOf);
    const contribution = sumUnread(sources);
    total += contribution;
    const finished = !countsInTotals(child);
    if (finished) {
      unreadByChild.set(id, { total: 0, own: unreadOf(child), finished });
      for (const source of sources) {
        if (source.total) nested[subtaskFilter(source.task)].push(source);
      }
    } else {
      unreadByChild.set(id, { total: contribution, own: sources[0].total, finished });
    }
  }
  return { total, unreadByChild, nested };
}

/** Mount once into the keyed task page region. Cache writes patch both
 * surfaces without closing the sheet or repainting its controls from scratch. */
export function mountTaskSubtasks(host, { deviceId, projectId, taskId, call, asksOnly = false }) {
  const place = { deviceId, projectId };
  const params = childListParams(projectId, taskId);
  const scopedAddress = tasksQueryAddress(deviceId, projectId, params);
  const wholeAddress = tasksAddress(deviceId, projectId);
  const actions = createSubtaskActions({ deviceId, projectId, parentId: taskId, call });
  const state = {
    support: { subtasks: false }, task: null, scoped: null, whole: null,
    pending: new Set(), adding: false, disposed: false,
    reviewsHtml: "", readOnly: false, draft: "", message: "",
  };
  let releaseScope = null;
  let followingLists = false;
  let sheet = null;
  const drawStrip = mountStrip(host, place, open, asksOnly, taskId);
  const folded = host.querySelector("[data-subtask-strip-alerts]");
  const asks = createTaskSubtaskAsks({ ...place, taskId, callRpc: call, onChange: paint });
  const details = asksOnly ? null : createTrackerTaskDetailsFeed({ ...place, onChange: paint });
  let branches = new Map();
  const snoozes = createSnoozeClock(paint);

  const columns = () => state.scoped?.columns?.length ? state.scoped.columns : (state.whole?.columns || []);
  const children = () => childrenOf(state.scoped?.tasks || state.whole?.tasks || [], taskId);
  const countsRows = () => Boolean(state.scoped || (state.whole && state.support.listSubtasks !== true));

  function paintFolded(beneath, unreadByChild) {
    const rows = sheet ? [] : alertingSubtasks(beneath, state);
    patchList(folded, rows, {
      keyOf: ({ task }) => task.id,
      render: ({ task, alerts }) => subtaskRowHtml(task, {
        place, columns: columns(), list: "folded", alerts, unread: unreadByChild?.get(task.id),
      }),
    });
    folded.hidden = !rows.length;
  }

  function paint() {
    if (state.disposed) return;
    host.hidden = state.support.subtasks !== true;
    if (host.hidden) return;
    const beneath = alertsBeneath(deviceId, taskId);
    const rows = asks.read();
    const alerts = countAlerts(beneath);
    if (asksOnly) {
      drawStrip(NO_PROGRESS, rows, 0, alerts);
      paintFolded(beneath);
      sheet?.sync({ asks: rows });
      return;
    }
    const lists = subtaskLists(children());
    const progress = countsRows() ? listProgress(lists) : detailProgress(state.task);
    snoozes.follow([...branches.values()].flat());
    const unread = readSubtaskUnread(branches, details.read());
    drawStrip(progress.total ? progress : listProgress(lists), rows, unread.total, alerts);
    paintFolded(beneath, unread.unreadByChild);
    sheet?.sync({ ...state, columns: columns(), lists, ...unread,
      asks: keepsAlerts(deviceId) ? subtaskAlertRows(deviceId, beneath) : rows });
  }

  function open(opener) {
    if (state.disposed || sheet || host.hidden || opener.hidden) return;
    const onClose = () => { sheet = null; paint(); };
    sheet = asksOnly ? openSubtaskAsksSheet({ place, opener, onClose }) : openSubtaskSheet({
      place, opener, onClose, draft: state.draft,
      onPlace: (childId, action) => void placeChild(childId, action),
      onAdd: (title) => void addChild(title),
      onDraft: (draft) => { state.draft = draft; },
    });
    paint();
  }

  function syncScope() {
    if (state.disposed) return;
    // Review pages need cached titles and columns only once a child alerts.
    if (asksOnly && !followingLists && alertsBeneath(deviceId, taskId).length) void followLists().then(paint);
    const wantsList = !asksOnly && state.support.listSubtasks === true;
    if (wantsList && !releaseScope) {
      releaseScope = registerScopedSync({ deviceId, projectId,
        scope: projectSyncScope(projectId, { parent_task_id: taskId }), queryParams: params });
    }
    if (!wantsList && releaseScope) {
      releaseScope();
      releaseScope = null;
    }
    syncAsks();
  }

  /** A bridge that keeps alerts says what is asked in them. */
  const syncAsks = () => asks.sync(keepsAlerts(deviceId) ? 0 : asksOpen(state.task), state.support);

  async function readSupport() {
    const support = await readSubtaskSupport(deviceId);
    if (state.disposed) return;
    state.support = support;
    syncScope();
  }
  async function readLists() {
    const [scoped, whole] = await readCachedMany([scopedAddress, wholeAddress]);
    if (state.disposed) return;
    state.scoped = listedTasks(scoped);
    state.whole = listedTasks(whole);
    if (asksOnly) return;
    const catalogue = state.whole?.tasks || [];
    const family = state.scoped
      ? [...catalogue.filter((task) => parentIdOf(task) !== taskId), ...children()]
      : catalogue;
    branches = subtaskBranches(taskId, family);
    await details.updateTasks([...branches.values()].flat().filter((task) => task.watched === true));
  }
  const reread = (read) => () => void read().then(paint);

  const watchers = [
    subscribeCache(subtaskSupportAddress(deviceId), reread(readSupport)),
    onAlertsChanged((changed) => { if (changed === deviceId) { syncScope(); paint(); } }),
  ];

  function followLists() {
    followingLists = true;
    watchers.push(subscribeCache(scopedAddress, reread(readLists)), subscribeCache(wholeAddress, reread(readLists)));
    return readLists();
  }

  async function placeChild(childId, action) {
    state.pending.add(childId);
    state.message = "";
    paint();
    try {
      await actions.place(childId, action);
    } catch (error) {
      state.message = `${PLACE_FAILURES[action] || "Could not move it"}: ${messageOf(error)}`;
    } finally {
      state.pending.delete(childId);
      paint();
    }
  }

  async function addChild(title) {
    state.adding = true;
    state.draft = "";
    state.message = "";
    paint();
    try {
      await actions.add(title);
    } catch (error) {
      state.draft ||= title;
      sheet?.restoreDraft(title);
      state.message = `Could not add the sub-task: ${messageOf(error)}`;
    } finally {
      state.adding = false;
      paint();
    }
  }

  const reads = [loadAlerts([deviceId]).then(syncScope), readSupport(), ...(asksOnly ? [] : [followLists()])];
  const ready = Promise.all(reads).then(paint);

  return {
    ready,
    open,
    update(task, { reviewsHtml = "", readOnly = false } = {}) {
      Object.assign(state, { task, reviewsHtml, readOnly });
      syncAsks();
      paint();
    },
    dispose() {
      state.disposed = true;
      watchers.forEach((unwatch) => unwatch());
      snoozes.dispose();
      asks.dispose();
      details?.dispose();
      releaseScope?.();
      sheet?.dispose();
      sheet = null;
    },
  };
}

/**
 * The page's hold on the section: whether the cached greeting offers it
 * (`support()`, read before the page's first cold paint through `ready`), and
 * the one mount inside whichever region the page's parts stood up. `sync`
 * runs after every paint; `onSupport` asks the page to paint again when the
 * cached greeting changes its answer.
 */
export function createTaskSubtaskRegion({ deviceId, projectId, taskId, call, onSupport }) {
  let support = { subtasks: false, listSubtasks: false };
  let mounted = null;
  let disposed = false;
  const read = async () => {
    const next = await readSubtaskSupport(deviceId);
    if (disposed || JSON.stringify(next) === JSON.stringify(support)) return false;
    support = next;
    return true;
  };
  const unwatch = subscribeCache(subtaskSupportAddress(deviceId), () => void read().then((changed) => changed && onSupport()));
  const unmount = () => {
    if (!mounted) return;
    mounted.section.dispose();
    mounted.region.hidden = true;
    mounted = null;
  };
  return {
    ready: read(),
    support: () => support,
    open(opener) {
      const section = mounted?.section;
      void section?.ready.then(() => {
        if (mounted?.section === section) section.open(opener);
      });
    },
    sync(region, task, options) {
      if (mounted && mounted.region !== region) unmount();
      if (!region || support.subtasks !== true) return unmount();
      mounted ||= { region, section: mountTaskSubtasks(region, { deviceId, projectId, taskId, call, asksOnly: options.asksOnly }) };
      mounted.section.update(task, options);
    },
    dispose() {
      disposed = true;
      unwatch();
      unmount();
    },
  };
}
