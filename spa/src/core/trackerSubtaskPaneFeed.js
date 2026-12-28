// The Tasks pane only needs the cached greeting. A conversation's open
// Sub-tasks panel also follows the children of one task.
import { readCached, subscribeCache } from "./localCache.js";
import { projectSyncScope, registerScopedSync } from "./scopedSyncRegistry.js";
import { tasksAddress, tasksQueryAddress } from "./trackerCache.js";
import { childrenOf } from "./trackerSubtaskProgress.js";
import { NO_SUBTASK_SUPPORT, readSubtaskSupport, subtaskSupportAddress } from "./taskSubtaskSupport.js";

export function createSubtaskPaneFeed({ deviceId, onChange }) {
  let support = NO_SUBTASK_SUPPORT;
  let disposed = false;

  async function readSupport() {
    const next = await readSubtaskSupport(deviceId);
    if (disposed || JSON.stringify(next) === JSON.stringify(support)) return false;
    support = next;
    return true;
  }

  const unwatch = subscribeCache(subtaskSupportAddress(deviceId), () => {
    void readSupport().then((changed) => changed && onChange());
  });

  return {
    ready: readSupport(),
    support: () => support,
    dispose() { disposed = true; unwatch(); },
  };
}

// Use the project's cached children until the parent's scoped list arrives.
// Dropping scoped-list support releases that query and restores the fallback.
export function createTaskChildrenFeed({ deviceId, projectId, taskId, onChange }) {
  const params = { project_id: projectId, parent_task_id: taskId };
  const whole = tasksAddress(deviceId, projectId);
  const scoped = tasksQueryAddress(deviceId, projectId, params);
  let releaseScope;
  let wholeList = [];
  let scopedList;
  let disposed = false;

  async function readWhole() {
    const cached = await readCached(whole);
    if (disposed || !Array.isArray(cached?.value?.tasks)) return;
    wholeList = cached.value.tasks;
    onChange();
  }

  async function readScoped() {
    const current = releaseScope;
    const cached = await readCached(scoped);
    if (disposed || current !== releaseScope || !Array.isArray(cached?.value?.tasks)) return;
    scopedList = cached.value.tasks;
    onChange();
  }

  function syncScope() {
    if (disposed) return;
    const { listSubtasks } = greeting.support();
    if (listSubtasks && !releaseScope) {
      const unscope = registerScopedSync({ deviceId, projectId,
        scope: projectSyncScope(projectId, { parent_task_id: taskId }), queryParams: params });
      const unwatch = subscribeCache(scoped, readScoped);
      releaseScope = () => { unwatch(); unscope(); };
      void readScoped();
    } else if (!listSubtasks && releaseScope) {
      releaseScope();
      releaseScope = undefined;
      scopedList = undefined;
      onChange();
    }
  }

  const greeting = createSubtaskPaneFeed({ deviceId, onChange: syncScope });
  const unwatch = subscribeCache(whole, readWhole);
  return {
    ready: Promise.all([greeting.ready.then(syncScope), readWhole()]),
    children: () => childrenOf(scopedList || wholeList, taskId),
    dispose() {
      disposed = true;
      greeting.dispose();
      unwatch();
      releaseScope?.();
    },
  };
}
