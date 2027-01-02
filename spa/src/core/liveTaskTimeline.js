import { deviceSession } from "./deviceReconnect.js";
import { followProjectedView, patchViewItems, validViewItems } from "./liveProjectedView.js";
import { preserveCommentReads } from "./commentReadCache.js";
import { cachedTaskComments, copyCommentSecrets } from "./taskSecretCoverage.js";
import { mergeTaskTimeline, taskTimelineFields } from "./taskTimelineWindow.js";
import { readTaskTimelineV2 } from "./taskHistoryV2.js";
import { taskAddress } from "./trackerCache.js";

export function createLiveTaskTimeline(state, fallback) {
  let held = null;
  const address = taskAddress(state.deviceId, state.projectId, state.taskId);
  const start = () => {
    const session = deviceSession(state.deviceId);
    if (held?.session === session && held?.live.active()) return;
    const previous = held;
    if (!session?.watchStream?.carriedData) { previous?.live.dispose(); held = null; return; }
    const active = () => !state.disposed && deviceSession(state.deviceId) === session;
    const live = followProjectedView({
      session, address, active,
      definition: {
        resource: `/v2/tasks/${encodeURIComponent(state.taskId)}/timeline?include=task`, field: "liveTaskTimeline",
        target: { topic: "task", task_id: state.taskId },
        validData: (data) => data?.task?.id === state.taskId && validViewItems(data),
      },
      apply: taskView,
      onFailure: fallback,
    });
    const current = { session, live, accepted: false };
    held = current;
    void live.ready.then((accepted) => {
      previous?.live.dispose();
      if (held === current) current.accepted = accepted;
    });
  };
  return {
    start,
    active: () => held?.accepted === true && held.live.active(),
    dispose: () => { held?.live.dispose(); held = null; },
  };
}

function taskView(held, data, _cursor, _database, replace, snapshot) {
  const task = { ...held?.task, ...data.task };
  const cached = cachedTaskComments(held);
  if (snapshot) {
    const page = data.timeline_order === "newest_first" ? readTaskTimelineV2(data, task.id) : {
      timeline: data.items, next_cursor: data.next_cursor, has_more: data.has_more === true,
      timeline_incarnation: data.timeline_incarnation,
    };
    return mergeTaskTimeline(replace ? null : held, { ...held, task, ...taskTimelineFields(page) });
  }
  const items = preserveCommentReads(copyCommentSecrets(data.items, cached), cached);
  const timeline = patchViewItems(held?.timeline || [], items, data.removed || []);
  return { ...held, task, timeline };
}
