import { needsCommentSecrets } from "./taskSecretCoverage.js";
import { requestTaskDetail, supplementTaskCommentSecrets } from "./taskTimelinePages.js";
import { taskAddress } from "./trackerCache.js";

export function watchTaskCommentSecretCoverage({ owner, rows, active }) {
  const attempted = new Set();
  let pending = false, opening = 0;

  async function hydrate(anchor, generation) {
    const scope = owner();
    const current = () => active() && scope.accept() && opening === generation;
    const request = await requestTaskDetail({ ...scope, anchor, secretOnly: true, active: current });
    if (!request?.accept()) return false;
    const address = taskAddress(scope.deviceId, scope.projectId, scope.taskId);
    return supplementTaskCommentSecrets(address, anchor, request.answer, request.accept);
  }

  function refresh() {
    if (pending || !active()) return;
    const row = rows().findLast(item => needsCommentSecrets(item) && !attempted.has(item.key));
    if (!row) return;
    const generation = opening;
    pending = true;
    attempted.add(row.key);
    // Cache publication schedules the next read only after this window has
    // supplied its descriptors. Failed or unsupported reads stop until a new
    // cache update or greeting gives the page another reason to ask.
    void hydrate(row.key, generation).catch(() => false).finally(() => {
      if (opening === generation) pending = false;
    });
  }

  return { refresh, reconnect() {
    opening += 1;
    pending = false;
    attempted.clear();
    refresh();
  } };
}
