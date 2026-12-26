// The task's own controls in the chat's header (#467): status, priority,
// labels, assignee, notification level (#506) and the More menu.
//
// They are the full page's, markup and pickers (core/trackerTaskHeader.js,
// core/trackerTaskInfo.js), standing in one row. This module gives them what
// that page gives them: the review the task has, what the bridge offers, and
// where the task leads. All of it is read from the cache.

import { readCached, subscribeCache } from "./localCache.js";
import { agentModelsFromFeed } from "./agentModelBadge.js";
import { assignableAgents } from "./trackerAssignee.js";
import { taskLinkRows } from "./trackerLinks.js";
import { reviewAddress } from "./taskReviewCache.js";
import { readReviewSupport, reviewSupportAddress } from "./taskReviewSupport.js";
import { createTaskMetadataActions } from "./taskMetadataActions.js";
import { createTaskLevelControl } from "./taskLevelControl.js";
import { dispatchTaskAction } from "./taskActionDispatch.js";
import { createTaskHeader, taskMenusHtml, taskReviewRequestHtml, taskMetaHtml } from "./trackerTaskHeader.js";
import { UNASKED_CATALOG } from "./modelCatalog.js";

/** What the cache knows about the task's review and what this device's bridge
 *  can do with one. `changed()` is told when either is written. */
function watchReview(state, changed) {
  const address = reviewAddress(state);
  const known = { review: null, reviewSupport: {}, forTask: false };
  async function readReview() {
    const review = (await readCached(address))?.value?.review || null;
    if (state.disposed) return;
    known.review = review;
    changed();
  }
  async function readSupport() {
    const support = await readReviewSupport(state.deviceId);
    if (state.disposed) return;
    known.reviewSupport = support;
    known.forTask = support.forTask;
    changed();
  }
  const stops = [
    subscribeCache(address, () => void readReview()),
    subscribeCache(reviewSupportAddress(state.deviceId), () => void readSupport()),
  ];
  void readReview();
  void readSupport();
  return { known, dispose: () => stops.forEach((stop) => stop()) };
}

/**
 * `state` is the chat's own. `reads` takes the task again after a write.
 * `body` is the task's message (core/taskChatMessage.js), which the menu's
 * Edit body opens. `onChange()` asks for a repaint.
 */
export function createTaskChatControls(host, state, { reads, body, readOnly, catalog, refreshCatalog, navigate, onChange }) {
  const headerElement = host.querySelector(".task-chat-header");
  const review = watchReview(state, onChange);
  const level = createTaskLevelControl(state, onChange);
  let mounted = false;

  async function dispatch(owner, method, params) {
    const answer = await dispatchTaskAction(owner, method, params);
    if (!state.disposed && owner.accept()) await reads.refresh();
    return answer;
  }
  const header = createTaskHeader({
    scope: {
      deviceId: state.deviceId, projectId: state.projectId, taskId: state.taskId, call: state.callRpc,
      onEdgesChanged: () => void reads.refresh(),
    },
    catalog: catalog || (() => UNASKED_CATALOG), refreshCatalog, navigate,
    actions: { ...createTaskMetadataActions({ state, readOnly, dispatch }), level: level.pick, editBody: body.edit },
  });

  function contextFor(task, drawn) {
    const feed = state.feed();
    const place = { deviceId: state.deviceId, projectId: state.projectId, projectKey: state.projectKey };
    return {
      ...drawn, ...review.known,
      agentGroups: assignableAgents(feed, state.projectKey),
      agentModels: agentModelsFromFeed(feed, state.projectKey),
      links: taskLinkRows(task, place, feed),
      reviewAssignee: task.assignee,
      keepPriority: true,
      level: level.shown(),
      readOnly: readOnly(),
      canEditBody: body.canEdit() && !readOnly(),
    };
  }

  function mount(task, context) {
    for (const [part, html] of [["meta", taskMetaHtml(task, context, true)],
      ["request", taskReviewRequestHtml(task, context)], ["actions", taskMenusHtml(task, context)]]) {
      headerElement.querySelector(`[data-task-chat-${part}]`).innerHTML = html;
    }
    header.mount(headerElement);
    mounted = true;
  }

  return {
    openStatus: header.openStatus,
    reviewSupport: () => review.known.reviewSupport,
    paint(task, drawn) {
      if (!task) return;
      const context = contextFor(task, drawn);
      if (!mounted) mount(task, context);
      header.sync(task, context);
    },
    dispose() {
      review.dispose();
      level.dispose();
      header.dispose();
    },
  };
}
