// The Tasks pane's Later tab (#1228): the project's Later list, parented or
// not, each item promotable.
//
// A later item is `later && state == open && status != done` (Sub-tasks Plan
// "Derived, never stored"). The rows come from the project's `later: true`
// list once its scoped sync lands, and from the project's whole cached list
// before it; a row's parent is looked up in the whole list. The scope is held
// only while the tab is drawn, and only when the bridge lists sub-tasks.
//
// Promote goes through the task page's own actions
// (core/taskSubtaskActions.js): the row changes in every list this device
// holds before the call, and a refusal writes back what they held. A promoted
// row keeps its place in the later list with `later: false`, so this view
// drops it by reading, not by the list's membership changing.

import { readCached, subscribeCache } from "./localCache.js";
import { messageOf } from "./text.js";
import { projectSyncScope, registerScopedSync } from "./scopedSyncRegistry.js";
import { tasksAddress, tasksQueryAddress } from "./trackerCache.js";
import { isFinished } from "./trackerModel.js";
import { parentIdOf } from "./trackerSubtaskProgress.js";
import { createSubtaskActions, laterListParams } from "./taskSubtaskActions.js";
import { paintLaterList } from "./trackerLaterRender.js";

export const isLaterItem = (task) => task?.later === true && !isFinished(task);

const listedTasks = (cached) => (Array.isArray(cached?.value?.tasks) ? cached.value.tasks : null);

/** The Later list's rows, newest first, each with its parent from `whole`. */
export function laterEntries(tasks, whole) {
  const byId = new Map(whole.map((task) => [task.id, task]));
  return tasks.filter(isLaterItem)
    .sort((one, other) => (other.number || 0) - (one.number || 0))
    .map((task) => ({ task, parent: byId.get(parentIdOf(task)) || null }));
}

/**
 * `support()` is the pane's cached sub-task support; `narrowed` is a
 * workspace's tab, which has no Later list of its own. `onChange` asks the
 * pane to paint again.
 */
export function createLaterView({ deviceId, projectId, call, support, narrowed = false, onChange }) {
  const params = laterListParams(projectId);
  const scopedAddress = tasksQueryAddress(deviceId, projectId, params);
  const wholeAddress = tasksAddress(deviceId, projectId);
  const actions = createSubtaskActions({ deviceId, projectId, listParams: [params], call });
  const state = { scoped: null, whole: [], pending: new Set(), error: "", shown: false, disposed: false };
  let releaseScope = null;

  const changed = () => { if (!state.disposed) onChange(); };
  const readScoped = async () => { state.scoped = listedTasks(await readCached(scopedAddress)); };
  const readWhole = async () => { state.whole = listedTasks(await readCached(wholeAddress)) || []; };
  const watchers = [
    subscribeCache(scopedAddress, () => void readScoped().then(changed)),
    subscribeCache(wholeAddress, () => void readWhole().then(changed)),
  ];

  const available = () => !narrowed && support().subtasks === true;

  function holdScope() {
    const wanted = state.shown && available() && support().listSubtasks === true;
    if (wanted && !releaseScope) {
      releaseScope = registerScopedSync({ deviceId, projectId, scope: projectSyncScope(projectId, { later: true }), queryParams: params });
    }
    if (!wanted && releaseScope) {
      releaseScope();
      releaseScope = null;
    }
  }

  async function promote(taskId) {
    state.pending.add(taskId);
    state.error = "";
    changed();
    try {
      await actions.place(taskId, "promote");
    } catch (error) {
      state.error = `Could not promote it: ${messageOf(error)}`;
    } finally {
      state.pending.delete(taskId);
      changed();
    }
  }

  function wire(row) {
    row.onclick = (event) => {
      const press = event.target.closest?.("[data-later-promote]");
      if (press && !press.disabled) void promote(press.dataset.laterPromote);
    };
  }

  return {
    ready: Promise.all([readScoped(), readWhole()]),
    available,
    /** Whether the pane is drawing this tab: the scope follows it. */
    showing(shown) {
      state.shown = shown === true;
      holdScope();
    },
    paint(body, { columns, href }) {
      paintLaterList(body, laterEntries(state.scoped || state.whole, state.whole), {
        columns, href, pending: state.pending, error: state.error, wire,
      });
    },
    dispose() {
      state.disposed = true;
      watchers.forEach((unwatch) => unwatch());
      releaseScope?.();
      releaseScope = null;
    },
  };
}
