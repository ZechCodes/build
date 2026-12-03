// The task page's Sub-tasks section, kept for the life of the page (#1228).
//
// Mounted once into the region the page's parts hold for it
// (core/trackerTaskRender.js SUBTASKS_REGION) and filled in place: rows are
// keyed, and the Add field is one node for the mount, so a push, a
// placement or a new child never takes the reader's caret, focus or scroll.
//
// Everything drawn is cached: whether the bridge has sub-tasks (the cached
// greeting), the progress (the page's cached detail, handed in by `update`),
// and the children (the parent's scoped list once it lands, the project's
// whole cached list before it). Without the capability the region stays
// hidden and holds nothing.

import { readCached, subscribeCache } from "./localCache.js";
import { messageOf } from "./text.js";
import { patchList } from "./patchList.js";
import { projectSyncScope, registerScopedSync } from "./scopedSyncRegistry.js";
import { tasksAddress, tasksQueryAddress } from "./trackerCache.js";
import { childrenOf, subtaskProgress } from "./trackerSubtaskProgress.js";
import { taskProgressRowsHtml } from "./trackerTaskProgressRender.js";
import { readSubtaskSupport, subtaskSupportAddress } from "./taskSubtaskSupport.js";
import { childListParams, createSubtaskActions } from "./taskSubtaskActions.js";
import { subtaskLists, subtaskRowHtml, subtaskSectionFrameHtml } from "./taskSubtaskSectionRender.js";

const PLACE_FAILURES = Object.freeze({
  later: "Could not mark it for later",
  promote: "Could not promote it",
  detach: "Could not detach it",
});

const listedTasks = (cached) => (Array.isArray(cached?.value?.tasks) ? cached.value : null);

function sectionParts(section) {
  const pick = (selector) => section.querySelector(selector);
  return {
    progress: pick("[data-subtasks-progress]"),
    required: pick("[data-subtasks-required]"),
    empty: pick("[data-subtasks-empty]"),
    later: pick("[data-subtasks-later]"),
    laterCount: pick("[data-subtasks-later-count]"),
    laterList: pick("[data-subtasks-later-list]"),
    reviews: pick("[data-subtasks-reviews]"),
    form: pick("[data-subtask-add]"),
    title: pick("[data-subtask-title]"),
    submit: pick("[data-subtask-submit]"),
    error: pick("[data-subtasks-error]"),
  };
}

/** On an older bridge, use the rows drawn under the progress once their list is
 *  read (the parent's scoped list, or the whole list on a bridge with no
 *  such scope), so a placement moves it with the rows. Before that, and
 *  while the whole list stands in for the scope, it shows the detail's own
 *  counts, as the board card does. */
const progressHtml = (task, lists) => {
  const counts = lists && {
    ...task?.subtasks,
    required: lists.required.length,
    required_done: lists.required.filter((child) => child.status === "done").length,
  };
  const progress = subtaskProgress(counts ? { ...task, subtasks: counts } : task);
  return taskProgressRowsHtml(task, progress?.bar);
};

const setHtml = (element, html) => {
  if (element.innerHTML !== html) element.innerHTML = html;
};

/**
 * Mount the section into `host`. `update(task, { reviewsHtml })` hands it the
 * page's cached detail and the reviews row the head no longer draws.
 */
export function mountTaskSubtasks(host, { deviceId, projectId, taskId, call }) {
  host.innerHTML = subtaskSectionFrameHtml();
  const parts = sectionParts(host);
  const place = { deviceId, projectId };
  const params = childListParams(projectId, taskId);
  const scopedAddress = tasksQueryAddress(deviceId, projectId, params);
  const wholeAddress = tasksAddress(deviceId, projectId);
  const actions = createSubtaskActions({ deviceId, projectId, parentId: taskId, call });
  const state = { support: { subtasks: false }, task: null, scoped: null, whole: null, pending: new Set(), adding: false, disposed: false };
  let releaseScope = null;

  const columns = () => state.scoped?.columns?.length ? state.scoped.columns : (state.whole?.columns || []);
  const children = () => childrenOf(state.scoped?.tasks || state.whole?.tasks || [], taskId);
  const countsRows = () => Boolean(state.scoped || (state.whole && state.support.listSubtasks !== true));

  function paintList(container, rows, list) {
    patchList(container, rows, {
      keyOf: (child) => child.id,
      render: (child) => subtaskRowHtml(child, { place, columns: columns(), list, pending: state.pending.has(child.id) }),
    });
  }

  function paint() {
    if (state.disposed) return;
    host.hidden = state.support.subtasks !== true;
    if (host.hidden) return;
    const lists = subtaskLists(children());
    const { required, later } = lists;
    setHtml(parts.progress, progressHtml(state.task, countsRows() ? lists : null));
    paintList(parts.required, required, "required");
    parts.empty.hidden = required.length > 0 || later.length > 0;
    paintList(parts.laterList, later, "later");
    parts.later.hidden = later.length === 0;
    parts.laterCount.textContent = later.length ? `(${later.length})` : "";
    parts.submit.disabled = state.adding;
  }

  const say = (words) => {
    parts.error.textContent = words;
    parts.error.hidden = !words;
  };

  function syncScope() {
    if (state.support.listSubtasks === true && !releaseScope) {
      releaseScope = registerScopedSync({ deviceId, projectId,
        scope: projectSyncScope(projectId, { parent_task_id: taskId }), queryParams: params });
    }
    if (state.support.listSubtasks !== true && releaseScope) {
      releaseScope();
      releaseScope = null;
    }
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
    say("");
    paint();
    try {
      await actions.place(childId, action);
    } catch (error) {
      if (!state.disposed) say(`${PLACE_FAILURES[action] || "Could not move it"}: ${messageOf(error)}`);
    } finally {
      state.pending.delete(childId);
      paint();
    }
  }

  async function addChild(title) {
    state.adding = true;
    parts.title.value = "";
    say("");
    paint();
    try {
      await actions.add(title);
    } catch (error) {
      if (state.disposed) return;
      if (!parts.title.value) parts.title.value = title;
      say(`Could not add the sub-task: ${messageOf(error)}`);
    } finally {
      state.adding = false;
      paint();
    }
  }

  host.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-subtask-place]");
    if (!button || button.disabled) return;
    void placeChild(button.dataset.subtaskId, button.dataset.subtaskPlace);
  });
  parts.form.addEventListener("submit", (event) => {
    event.preventDefault();
    const title = parts.title.value.trim();
    if (title && !state.adding) void addChild(title);
  });

  const ready = Promise.all([readSupport(), readScoped(), readWhole()]).then(paint);

  return {
    ready,
    update(task, { reviewsHtml = "" } = {}) {
      state.task = task;
      setHtml(parts.reviews, reviewsHtml);
      paint();
    },
    dispose() {
      state.disposed = true;
      watchers.forEach((unwatch) => unwatch());
      releaseScope?.();
      releaseScope = null;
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
    mounted?.section.dispose();
    mounted = null;
  };
  return {
    ready: read(),
    support: () => support,
    sync(region, task, reviewsHtml) {
      if (mounted && mounted.region !== region) unmount();
      if (!region || support.subtasks !== true) return unmount();
      mounted ||= { region, section: mountTaskSubtasks(region, { deviceId, projectId, taskId, call }) };
      mounted.section.update(task, { reviewsHtml });
    },
    dispose() {
      disposed = true;
      unwatch();
      unmount();
    },
  };
}
