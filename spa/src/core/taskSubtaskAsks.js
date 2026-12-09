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
import { patchInnerHtml } from "./domPatch.js";
import { hashFromRoute } from "./router.js";
import { projectSyncScope, registerScopedSync } from "./scopedSyncRegistry.js";
import { subtaskAsk } from "./taskSubtaskAskModel.js";
import { subtaskAskRowsHtml } from "./taskSubtaskAskRender.js";
import { taskUnreadCount } from "./taskUnread.js";
import { esc } from "./text.js";
import { ATTENTION_REASONS, taskAttention } from "./trackerAttentionModel.js";
import { tasksQueryAddress } from "./trackerCache.js";
import { createTrackerTaskDetailsFeed } from "./trackerTaskDetailsFeed.js";
import { childrenOf, subtaskProgress } from "./trackerSubtaskProgress.js";
import { readSubtaskSupport, subtaskSupportAddress } from "./taskSubtaskSupport.js";

export const SUBTASK_ASKS_SLOT = "[data-task-subtask-asks]";

/** The scoped list of a parent's children that are asking the user. */
export const askingChildrenParams = (projectId, parentId) =>
  ({ project_id: projectId, parent_task_id: parentId, attention_rule: "asked" });

/** The section's HTML, or "" when there is nothing to ask about. `asking` is
 *  projected from the scoped list and any cached timelines. */
export function subtaskAsksHtml(words, asking, place) {
  if (!words) return "";
  const href = (child) => hashFromRoute({ name: "trackerTask", ...place, taskId: child.id });
  const links = subtaskAskRowsHtml(asking, href);
  return `<section class="task-rail-section task-subtask-asks"><h2>${esc(words)}</h2>${links}</section>`;
}

// The rail's "asked" scope includes review-service asks as well as direct mentions.
const scopedAttention = { askedOnly: true, reviewSupport: { verdictDelivery: true } };
const scopedReasons = (task) => taskAttention(task, scopedAttention).reasons;

function askFromScopedRow(task, detail) {
  return { ...subtaskAsk(task, scopedReasons(task), detail, scopedAttention), unread: taskUnreadCount(task, detail) };
}

export function mountTaskSubtaskAsks(host, { deviceId, projectId, taskId, callRpc }) {
  const place = { deviceId, projectId };
  const params = askingChildrenParams(projectId, taskId);
  const address = tasksQueryAddress(deviceId, projectId, params);
  let support = { listSubtasks: false };
  let words = "";
  let asking = [];
  let scope = null;
  let painted = null;
  let slot = null;
  let disposed = false;
  let details = null;

  function paint() {
    const current = host.querySelector(SUBTASK_ASKS_SLOT);
    if (!current) return;
    const cached = details?.read();
    const rows = asking.map((task) => askFromScopedRow(task, cached?.get(task.id)));
    const html = support.listSubtasks ? subtaskAsksHtml(words, rows, place) : "";
    if (current === slot && html === painted) return;
    slot = current;
    painted = html;
    patchInnerHtml(slot, html);
    slot.hidden = !html;
  }

  function releaseDetails() {
    details?.dispose();
    details = null;
  }

  function updateDetails() {
    if (!asking.length) {
      releaseDetails();
      return;
    }
    details ??= createTrackerTaskDetailsFeed({ deviceId, projectId, callRpc, detailOnDemandOnly: true, onChange: paint });
    const requests = asking.filter((task) => scopedReasons(task).includes(ATTENTION_REASONS.inbox)).map((task) => task.id);
    details.setDetailDemand(requests);
    void details.updateTasks(asking);
  }

  async function readAsking() {
    const reading = scope;
    const cached = await readCached(address);
    if (disposed || reading !== scope || !Array.isArray(cached?.value?.tasks)) return;
    asking = childrenOf(cached.value.tasks, taskId);
    updateDetails();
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
      asking = [];
      releaseDetails();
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
      releaseDetails();
    },
  };
}
