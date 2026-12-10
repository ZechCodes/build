// The parent's cached ask count holds a scoped list of its asking children.
// Cached child details supply the latest unread question when available.

import { readCached, subscribeCache } from "./localCache.js";
import { projectSyncScope, registerScopedSync } from "./scopedSyncRegistry.js";
import { subtaskAsk } from "./taskSubtaskAskModel.js";
import { taskUnreadCount } from "./taskUnread.js";
import { ATTENTION_REASONS, taskAttention } from "./trackerAttentionModel.js";
import { tasksQueryAddress } from "./trackerCache.js";
import { createTrackerTaskDetailsFeed } from "./trackerTaskDetailsFeed.js";
import { childrenOf } from "./trackerSubtaskProgress.js";

const scopedAttention = { askedOnly: true, reviewSupport: { verdictDelivery: true } };
const scopedReasons = (task) => taskAttention(task, scopedAttention).reasons;

function askFromScopedRow(task, detail) {
  return { ...subtaskAsk(task, scopedReasons(task), detail, scopedAttention), unread: taskUnreadCount(task, detail) };
}

export function createTaskSubtaskAsks({ deviceId, projectId, taskId, callRpc, onChange }) {
  const params = { project_id: projectId, parent_task_id: taskId, attention_rule: "asked" };
  const address = tasksQueryAddress(deviceId, projectId, params);
  let asking = [];
  let scope = null;
  let details = null;

  function updateDetails() {
    if (!asking.length) {
      details?.dispose();
      details = null;
      return;
    }
    details ??= createTrackerTaskDetailsFeed({ deviceId, projectId, callRpc, detailOnDemandOnly: true, onChange });
    const requests = asking.filter((task) => scopedReasons(task).includes(ATTENTION_REASONS.inbox)).map((task) => task.id);
    details.setDetailDemand(requests);
    void details.updateTasks(asking);
  }

  async function readAsking() {
    const reading = scope;
    const cached = await readCached(address);
    if (reading !== scope || !Array.isArray(cached?.value?.tasks)) return;
    asking = childrenOf(cached.value.tasks, taskId);
    updateDetails();
    onChange();
  }

  function stop() {
    scope?.();
    scope = null;
    asking = [];
    updateDetails();
  }

  return {
    read() {
      const cached = details?.read();
      return asking.map((task) => askFromScopedRow(task, cached?.get(task.id)));
    },
    sync(count, support) {
      if (!support.listSubtasks || !count) return stop();
      if (scope) return;
      const release = registerScopedSync({ deviceId, projectId,
        scope: projectSyncScope(projectId, { parent_task_id: taskId, attention_rule: "asked" }), queryParams: params });
      const unwatch = subscribeCache(address, () => void readAsking());
      scope = () => { unwatch(); release(); };
      void readAsking();
    },
    dispose: stop,
  };
}
