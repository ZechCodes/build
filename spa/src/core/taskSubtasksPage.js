// The strip and any open sheet share cached child records, including the
// parent's scoped list once it lands and the project's list before it.

import { readCached, subscribeCache } from "./localCache.js";
import { messageOf } from "./text.js";
import { patchList } from "./patchList.js";
import { projectSyncScope, registerScopedSync } from "./scopedSyncRegistry.js";
import { tasksAddress, tasksQueryAddress } from "./trackerCache.js";
import { childrenOf, subtaskProgress } from "./trackerSubtaskProgress.js";
import { readSubtaskSupport, subtaskSupportAddress } from "./taskSubtaskSupport.js";
import { childListParams, createSubtaskActions } from "./taskSubtaskActions.js";
import { createTaskSubtaskAsks } from "./taskSubtaskAsks.js";
import { subtaskAskRowHtml } from "./taskSubtaskAskRender.js";
import { subtaskHref, subtaskLists, subtaskStripHtml } from "./taskSubtaskSectionRender.js";
import { openSubtaskSheet } from "./taskSubtaskSheet.js";

const PLACE_FAILURES = Object.freeze({
  later: "Could not mark it for later",
  promote: "Could not promote it",
  detach: "Could not detach it",
});
const MAX_STRIP_ASKS = 3;
const listedTasks = (cached) => (Array.isArray(cached?.value?.tasks) ? cached.value : null);
const asksOpen = (task) => task?.subtasks?.asks_open || 0;

function listProgress({ open, done, later }) {
  const requiredTotal = open.length + done.length;
  const completed = (children) => children.filter((child) => child.status === "done").length;
  if (requiredTotal) return { total: requiredTotal, done: completed(done) };
  return { total: later.length, done: completed(later) };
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

function mountStrip(host, place, open) {
  host.innerHTML = subtaskStripHtml();
  const strip = host.firstElementChild;
  const progress = strip.querySelector("progress");
  const count = strip.querySelector(".task-progress-count");
  const more = strip.querySelector("[data-subtasks-more]");
  const list = strip.querySelector("[data-subtask-strip-asks]");
  const show = strip.querySelector("[data-subtasks-show]");
  show.onclick = () => open(show);

  return ({ total, done }, asks, askCount) => {
    strip.hidden = !total && !askCount;
    progress.hidden = count.hidden = total === 0;
    if (progress.max !== total && total) progress.max = total;
    if (progress.value !== done) progress.value = done;
    const accessibleCount = `${done} of ${total} sub-tasks done`;
    if (progress.getAttribute("aria-valuetext") !== accessibleCount) progress.setAttribute("aria-valuetext", accessibleCount);
    const words = `${done}/${total}`;
    if (count.textContent !== words) count.textContent = words;

    const shown = asks.slice(0, MAX_STRIP_ASKS);
    const extra = askCount - shown.length;
    const notice = extra > 0 ? overflowNotice(extra, shown.length) : "";
    more.hidden = extra <= 0;
    if (more.textContent !== notice) more.textContent = notice;
    patchList(list, shown, {
      keyOf: (ask) => ask.task.id,
      render: (ask) => subtaskAskRowHtml(ask, (task) => subtaskHref(place, task.id)),
    });
    list.hidden = !shown.length;
  };
}

/** Mount once into the keyed task page region. Cache writes patch both
 * surfaces without closing the sheet or repainting its controls from scratch. */
export function mountTaskSubtasks(host, { deviceId, projectId, taskId, call }) {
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
  let sheet = null;
  const drawStrip = mountStrip(host, place, open);
  const asks = createTaskSubtaskAsks({ ...place, taskId, callRpc: call, onChange: paint });

  const columns = () => state.scoped?.columns?.length ? state.scoped.columns : (state.whole?.columns || []);
  const children = () => childrenOf(state.scoped?.tasks || state.whole?.tasks || [], taskId);
  const countsRows = () => Boolean(state.scoped || (state.whole && state.support.listSubtasks !== true));

  function paint() {
    if (state.disposed) return;
    host.hidden = state.support.subtasks !== true;
    if (host.hidden) return;
    const lists = subtaskLists(children());
    const progress = countsRows() ? listProgress(lists) : detailProgress(state.task);
    const rows = asks.read();
    const cachedCount = state.support.listSubtasks ? asksOpen(state.task) : 0;
    drawStrip(progress.total ? progress : listProgress(lists), rows, Math.max(cachedCount, rows.length));
    sheet?.sync({ ...state, columns: columns(), lists, asks: rows });
  }

  function open(opener) {
    if (state.disposed || sheet || host.hidden) return;
    sheet = openSubtaskSheet({
      place, opener, draft: state.draft,
      onClose: () => { sheet = null; },
      onPlace: (childId, action) => void placeChild(childId, action),
      onAdd: (title) => void addChild(title),
      onDraft: (draft) => { state.draft = draft; },
    });
    paint();
  }

  function syncScope() {
    if (state.support.listSubtasks === true && !releaseScope) {
      releaseScope = registerScopedSync({ deviceId, projectId,
        scope: projectSyncScope(projectId, { parent_task_id: taskId }), queryParams: params });
    }
    if (state.support.listSubtasks !== true && releaseScope) {
      releaseScope();
      releaseScope = null;
    }
    asks.sync(asksOpen(state.task), state.support);
  }

  async function readSupport() {
    const support = await readSubtaskSupport(deviceId);
    if (state.disposed) return;
    state.support = support;
    syncScope();
  }
  const readScoped = async () => { state.scoped = listedTasks(await readCached(scopedAddress)); };
  const readWhole = async () => { state.whole = listedTasks(await readCached(wholeAddress)); };
  const reread = (read) => () => void read().then(paint);

  const watchers = [
    subscribeCache(subtaskSupportAddress(deviceId), reread(readSupport)),
    subscribeCache(scopedAddress, reread(readScoped)),
    subscribeCache(wholeAddress, reread(readWhole)),
  ];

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

  const ready = Promise.all([readSupport(), readScoped(), readWhole()]).then(paint);

  return {
    ready,
    open,
    update(task, { reviewsHtml = "", readOnly = false } = {}) {
      Object.assign(state, { task, reviewsHtml, readOnly });
      asks.sync(asksOpen(task), state.support);
      paint();
    },
    dispose() {
      state.disposed = true;
      watchers.forEach((unwatch) => unwatch());
      asks.dispose();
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
      mounted ||= { region, section: mountTaskSubtasks(region, { deviceId, projectId, taskId, call }) };
      mounted.section.update(task, options);
    },
    dispose() {
      disposed = true;
      unwatch();
      unmount();
    },
  };
}
