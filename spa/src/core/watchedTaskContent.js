// What a followed project's records say to a reader (#2033), for telling a
// write that changed something from one that repeats it. No DOM, no app imports.

import { TASK_CONTENT_CACHE } from "./taskContentAuthority.js";
import { TASK_FAMILY_CACHE, TASK_WATCH_CACHE } from "./taskWatchFacts.js";

/** The cache's own notes on where a task's parts came from. Every pass moves
 *  them. No row is made from them; what they decide about an unread count is
 *  in the count itself. */
const NO_NOTES = { [TASK_CONTENT_CACHE]: null, [TASK_WATCH_CACHE]: null, [TASK_FAMILY_CACHE]: null };
export const withoutNotes = (task) => (task ? { ...task, ...NO_NOTES } : null);

const taskContent = (task, detail, unreadOf) =>
  [withoutNotes(task), detail && { ...detail, task: withoutNotes(detail.task) }, unreadOf(task, detail)];

/** `source` as rows are made from it (core/watchedTaskRows.js), in plain objects and lists. */
export function sourceContent({ tasks, details, columns, askedOnly, reviewSupport, reviewFacts, runningAgentIds, projectAgentId, workspaces, unreadOf }) {
  return {
    columns, askedOnly, reviewSupport, projectAgentId, workspaces,
    reviewFacts: [...reviewFacts],
    running: [...runningAgentIds].sort(),
    tasks: tasks.map((task) => taskContent(task, details.get(task.id) || null, unreadOf)),
  };
}
