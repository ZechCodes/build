// The parent's cached ask count holds a scoped list of its asking children.
// Cached child details supply the latest unread question when available.

import { readCachedMany, subscribeCache } from "./localCache.js";
import { projectSyncScope, registerScopedSync } from "./scopedSyncRegistry.js";
import { subtaskAsk } from "./taskSubtaskAskModel.js";
import { taskUnreadCount } from "./taskUnread.js";
import { ATTENTION_REASONS, taskAttention } from "./trackerAttentionModel.js";
import { listAskedAt, tasksAddress, tasksQueryAddress } from "./trackerCache.js";
import { createTrackerTaskDetailsFeed } from "./trackerTaskDetailsFeed.js";
import { childrenOf } from "./trackerSubtaskProgress.js";

const scopedAttention = { askedOnly: true, reviewSupport: { verdictDelivery: true } };
const scopedReasons = (task, detail) => taskAttention(task, { ...scopedAttention, detail }).reasons;

function askFromScopedRow(task, detail) {
  const reasons = scopedReasons(task, detail);
  return reasons.length ? [{ ...subtaskAsk(task, reasons, detail, scopedAttention), unread: taskUnreadCount(task, detail) }] : [];
}

export function createTaskSubtaskAsks({ deviceId, projectId, taskId, callRpc, onChange }) {
  const params = { project_id: projectId, parent_task_id: taskId, attention_rule: "asked" };
  const address = tasksQueryAddress(deviceId, projectId, params);
  const whole = tasksAddress(deviceId, projectId);
  let asking = [];
  let readSerial = 0;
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
    const serial = ++readSerial;
    const [cached, catalogue] = await readCachedMany([address, whole]);
    if (reading !== scope || serial !== readSerial) return;
    const latest = listAskedAt(catalogue) >= listAskedAt(cached) ? catalogue?.value?.tasks || [] : [];
    const byId = new Map(latest.map((task) => [task.id, task]));
    const candidates = (cached?.value?.tasks || []).map((task) => byId.get(task.id) || task);
    asking = childrenOf(candidates, taskId).filter((task) => scopedReasons(task).length > 0);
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
      return asking.flatMap((task) => askFromScopedRow(task, cached?.get(task.id)));
    },
    sync(count, support) {
      if (!support.listSubtasks || !count) return stop();
      if (scope) return;
      const release = registerScopedSync({ deviceId, projectId,
        scope: projectSyncScope(projectId, { parent_task_id: taskId, attention_rule: "asked" }), queryParams: params });
      const unwatch = subscribeCache(address, () => void readAsking());
      const unwatchWhole = subscribeCache(whole, () => void readAsking());
      scope = () => { unwatch(); unwatchWhole(); release(); };
      void readAsking();
    },
    dispose: stop,
  };
}
