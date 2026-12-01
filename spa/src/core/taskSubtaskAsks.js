// "1 question for you" on a parent's task page (#1229, Sub-tasks Plan
// 3.6.3): the sub-tasks whose own questions put them in Needs you, each a
// link that opens that sub-task, where the question is answered.
//
// The count is the parent's cached `subtasks.asks_open`; the children that
// are asking are a scoped sync of the parent's `parent_task_id` list under
// the bridge's narrow attention rule (`attention_rule: "asked"`, the same
// fact `asks_open` counts). Everything paints from the cache: until that list
// is cached the section says how many are asking, without links. A bridge
// that does not list sub-tasks (the cached greeting) shows nothing.
//
// Self-contained: the page hands it its host and each task it paints; this
// fills the rail's `[data-task-subtask-asks]` slot and nothing else.

import { readCached, subscribeCache } from "./localCache.js";
import { hashFromRoute } from "./router.js";
import { projectSyncScope, registerScopedSync } from "./scopedSyncRegistry.js";
import { esc } from "./text.js";
import { tasksQueryAddress } from "./trackerCache.js";
import { childrenOf, subtaskProgress } from "./trackerSubtaskProgress.js";
import { readSubtaskSupport, subtaskSupportAddress } from "./taskSubtaskSupport.js";

export const SUBTASK_ASKS_SLOT = "[data-task-subtask-asks]";

/** The scoped list of a parent's children that are asking the user. */
export const askingChildrenParams = (projectId, parentId) =>
  ({ project_id: projectId, parent_task_id: parentId, attention_rule: "asked" });

const askLinkHtml = (child, place) => {
  const route = { name: "trackerTask", projectId: place.projectId, deviceId: place.deviceId, taskId: child.id };
  const label = child.number ? `#${child.number} ${child.title || "(untitled)"}` : child.title || "(untitled)";
  return `<li class="task-link"><a href="${esc(hashFromRoute(route))}" data-subtask-ask="${esc(child.id)}">${esc(label)}</a></li>`;
};

/** The section's HTML, or "" when there is nothing to ask about. `asking` is
 *  the cached asking children, or null before that list is cached. */
export function subtaskAsksHtml(words, asking, place) {
  if (!words) return "";
  const links = asking?.length ? `<ul class="task-links">${asking.map((child) => askLinkHtml(child, place)).join("")}</ul>` : "";
  return `<section class="task-rail-section task-subtask-asks"><h2>${esc(words)}</h2>${links}</section>`;
}

export function mountTaskSubtaskAsks(host, { deviceId, projectId, taskId }) {
  const place = { deviceId, projectId };
  const params = askingChildrenParams(projectId, taskId);
  const address = tasksQueryAddress(deviceId, projectId, params);
  let support = { listSubtasks: false };
  let words = "";
  let asking = null;
  let scope = null;
  let painted = null;
  let slot = null;
  let disposed = false;

  function paint() {
    const current = host.querySelector(SUBTASK_ASKS_SLOT);
    if (!current) return;
    const html = support.listSubtasks ? subtaskAsksHtml(words, asking, place) : "";
    if (current === slot && html === painted) return;
    slot = current;
    painted = html;
    slot.innerHTML = html;
    slot.hidden = !html;
  }

  async function readAsking() {
    const cached = await readCached(address);
    if (disposed || !scope || !Array.isArray(cached?.value?.tasks)) return;
    asking = childrenOf(cached.value.tasks, taskId);
    paint();
  }

  /** Hold the scope only while the parent says a child is asking. */
  function syncScope() {
    const wanted = support.listSubtasks && Boolean(words);
    if (wanted && !scope) {
      const release = registerScopedSync({ deviceId, projectId,
        scope: projectSyncScope(projectId, { parent_task_id: taskId, attention_rule: "asked" }), queryParams: params });
      const unwatch = subscribeCache(address, () => void readAsking());
      scope = () => { unwatch(); release(); };
      void readAsking();
    } else if (!wanted && scope) {
      scope();
      scope = null;
      asking = null;
    }
  }

  async function readSupport() {
    const next = await readSubtaskSupport(deviceId);
    if (disposed) return;
    support = next;
    syncScope();
    paint();
  }

  const supportWatcher = subscribeCache(subtaskSupportAddress(deviceId), () => void readSupport());
  const ready = readSupport();

  return {
    ready,
    /** Each task the page paints: its counts, and a slot a reframe stood up. */
    sync(task) {
      if (disposed) return;
      words = task?.id === taskId ? subtaskProgress(task)?.asks || "" : "";
      syncScope();
      paint();
    },
    dispose() {
      disposed = true;
      supportWatcher();
      scope?.();
      scope = null;
    },
  };
}
