// What the Tasks pane knows about sub-tasks (#1224): whether this device's
// bridge lists them (its cached greeting), whether the reader asked to see
// them on the Board and List, which cards they opened, and each open card's
// children. Everything is read from the cache; the pane paints from it.
//
// An open card's children come from a scoped sync of that parent's
// `parent_task_id` list once the bridge lists sub-tasks, and from the
// project's whole cached list until that record lands: never from the pane's
// filtered list, which would show only the children the filter matches. Only
// the most recently opened few of the cards on screen hold a scope, so open
// cards cannot crowd the pane's own query out of the registry's per-device
// cap, and a card filtered off the board gives its scope up.

import { readCached, subscribeCache } from "./localCache.js";
import { projectSyncScope, registerScopedSync } from "./scopedSyncRegistry.js";
import { tasksAddress, tasksQueryAddress } from "./trackerCache.js";
import { childrenOf, topLevelOnly } from "./trackerSubtaskProgress.js";
import { readSubtaskSupport, subtaskSupportAddress } from "./taskSubtaskSupport.js";

export const MAX_CHILD_SCOPES = 4;

const childParams = (projectId, parentId) => ({ project_id: projectId, parent_task_id: parentId });

export function createSubtaskPaneFeed({ deviceId, projectId, onChange, onSave }) {
  let support = { subtasks: false, listSubtasks: false };
  let showSubtasks = false;
  let expanded = [];
  let onScreen = new Set();
  let wholeList = [];
  let disposed = false;
  const scoped = new Map(); // parent id -> { release, tasks }
  const wholeAddress = tasksAddress(deviceId, projectId);

  async function readSupport() {
    const next = await readSubtaskSupport(deviceId);
    if (disposed) return false;
    const changed = JSON.stringify(next) !== JSON.stringify(support);
    support = next;
    syncScopes();
    return changed;
  }

  async function readWholeList() {
    const cached = await readCached(wholeAddress);
    if (disposed || !Array.isArray(cached?.value?.tasks)) return false;
    wholeList = cached.value.tasks;
    return true;
  }

  async function readChildren(parentId, entry) {
    const cached = await readCached(tasksQueryAddress(deviceId, projectId, childParams(projectId, parentId)));
    if (disposed || scoped.get(parentId) !== entry || !Array.isArray(cached?.value?.tasks)) return;
    entry.tasks = cached.value.tasks;
    onChange();
  }

  function openScope(parentId) {
    const params = childParams(projectId, parentId);
    const unscope = registerScopedSync({ deviceId, projectId,
      scope: projectSyncScope(projectId, { parent_task_id: parentId }), queryParams: params });
    const entry = { tasks: null };
    const unwatch = subscribeCache(tasksQueryAddress(deviceId, projectId, params), () => void readChildren(parentId, entry));
    entry.release = () => { unwatch(); unscope(); };
    scoped.set(parentId, entry);
    void readChildren(parentId, entry);
  }

  function syncScopes() {
    const open = support.listSubtasks ? expanded.filter((id) => onScreen.has(id)) : [];
    const wanted = new Set(open.slice(-MAX_CHILD_SCOPES));
    for (const [parentId, entry] of scoped) {
      if (wanted.has(parentId)) continue;
      entry.release();
      scoped.delete(parentId);
    }
    for (const parentId of wanted) if (!scoped.has(parentId)) openScope(parentId);
  }

  const supportWatcher = subscribeCache(subtaskSupportAddress(deviceId), () => {
    void readSupport().then((changed) => changed && onChange());
  });
  const wholeListWatcher = subscribeCache(wholeAddress, () => {
    void readWholeList().then((read) => read && expanded.length && onChange());
  });

  return {
    ready: Promise.all([readSupport(), readWholeList()]),
    support: () => support,
    showingSubtasks: () => showSubtasks,
    /** The Board's and List's tasks: top-level unless asked otherwise. */
    listed: (tasks) => topLevelOnly(tasks, support, showSubtasks),
    isExpanded: (parentId) => expanded.includes(parentId),
    /** An open card's direct children, scoped record first. */
    children: (parentId) => childrenOf(scoped.get(parentId)?.tasks || wholeList, parentId),
    /** The cards being drawn: only open ones among them hold a scope. */
    drawing(tasks) {
      onScreen = new Set(tasks.map((task) => task.id));
      syncScopes();
    },
    toggleExpanded(parentId) {
      expanded = expanded.includes(parentId) ? expanded.filter((id) => id !== parentId) : [...expanded, parentId];
      syncScopes();
      onSave();
      onChange();
    },
    setShowSubtasks(next) {
      showSubtasks = next === true;
      onSave();
      onChange();
    },
    snapshot: () => ({ showSubtasks, expandedCards: [...expanded] }),
    restore(saved) {
      showSubtasks = saved?.showSubtasks === true;
      expanded = Array.isArray(saved?.expandedCards) ? saved.expandedCards.filter((id) => typeof id === "string") : [];
      syncScopes();
    },
    dispose() {
      disposed = true;
      supportWatcher();
      wholeListWatcher();
      for (const entry of scoped.values()) entry.release();
      scoped.clear();
    },
  };
}
