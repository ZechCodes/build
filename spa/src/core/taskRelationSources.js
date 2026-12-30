// The groups of tasks one task is tied to (#231). Each is the same narrow
// thing, so nothing that draws them asks which one it has:
//
//   id, label, icon
//   count(task)     how many, from the task's own record
//   open({ deviceId, projectId, taskId, call, onChange }) → what its panel
//                   reads while it stands open:
//     read(task)      → { rows, note, more }   rows are tasks or the edges
//                       that name them; `more` reads further ones, or null
//     dispose()
import { alertsAt } from "./attentionBubble.js";
import { ICON_HOURGLASS, ICON_LIST_TREE, ICON_LOCK } from "./icons.js";
import { subscribeCache } from "./localCache.js";
import { createTaskBlocksFeed } from "./taskBlocksFeed.js";
import { isDoneSubtask, subtaskLists } from "./taskSubtaskSectionRender.js";
import { createTaskWaitingOnActions } from "./taskWaitingOnActions.js";
import { waitingOnEdges } from "./taskWaitingOnModel.js";
import { readTaskWaitingOnSupport, taskWaitingOnSupportAddress } from "./taskWaitingOnSupport.js";
import { createTaskChildrenFeed } from "./trackerSubtaskPaneFeed.js";

const listing = (rows, { note = "", more = null } = {}) => ({ rows, note, more });
const edgeRows = (edges) => edges.map((edge) => ({ ...edge, id: edge.task_id }));

/** The children the record counts: no reviews, none closed, and those set
 *  aside for later only while they are open. */
function countedChildren(children) {
  const { open, done, later } = subtaskLists(children);
  return [...open, ...done, ...later.filter((child) => !isDoneSubtask(child))];
}

const subtasks = Object.freeze({
  id: "subtasks", label: "Sub-tasks", icon: ICON_LIST_TREE,
  count: ({ subtasks: counts }) => (counts?.required || 0) + (counts?.later_open || 0),
  open({ deviceId, projectId, taskId, onChange }) {
    const feed = createTaskChildrenFeed({ deviceId, projectId, taskId, onChange });
    let read = false, disposed = false;
    void feed.ready.then(() => {
      read = true;
      if (!disposed) onChange();
    });
    return {
      read() {
        const rows = countedChildren(feed.children()).map((child) => ({
          ...child, alerts: alertsAt(deviceId, "task", child.id),
        }));
        return listing(rows, { note: read && !rows.length ? "Loading sub-tasks…" : "" });
      },
      dispose() { disposed = true; feed.dispose(); },
    };
  },
});

const prerequisites = Object.freeze({
  id: "prerequisites", label: "Prerequisites", icon: ICON_HOURGLASS,
  count: (task) => waitingOnEdges(task).length,
  open: () => ({ read: (task) => listing(edgeRows(waitingOnEdges(task))), dispose() {} }),
});

const blocked = Object.freeze({
  id: "blocked", label: "Blocked by this task", icon: ICON_LOCK,
  count: ({ dependencies }) => dependencies?.blocks_count || 0,
  open({ onChange, ...place }) {
    const feed = createTaskBlocksFeed({ ...place, onChange });
    const actions = createTaskWaitingOnActions(place);
    let supported = false, disposed = false;
    async function readSupport() {
      const value = await readTaskWaitingOnSupport(place.deviceId);
      if (disposed) return;
      supported = value;
      onChange();
    }
    const stopSupport = subscribeCache(taskWaitingOnSupportAddress(place.deviceId), readSupport);
    void readSupport();
    return {
      read(task) {
        feed.take(task);
        const cursor = supported && feed.nextCursor();
        return listing(edgeRows(feed.edges()), { more: cursor ? () => actions.blocks({ cursor }) : null });
      },
      dispose() { disposed = true; stopSupport(); feed.dispose(); },
    };
  },
});

/** In the order they are offered. */
export const TASK_RELATIONS = Object.freeze([subtasks, prerequisites, blocked]);
