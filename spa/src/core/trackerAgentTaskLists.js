// The two small task lists that decide what one agent is carrying: the tasks
// assigned to it and the tasks it tracks. Finishing a task takes its trackers
// off, so the tracked list alone would lose an agent's finished work.
//
// Registering a list is what has the sync layer read it: once now, again after
// a reconnect, and on each `tasks` push for the project. Everything here reads
// the cached records those reads publish.
import { subscribeCache } from "./localCache.js";
import { projectSyncScope, registerScopedSync } from "./scopedSyncRegistry.js";
import { listAskedAt, readTasksQueryCached, tasksQueryAddress } from "./trackerCache.js";

const filtersFor = (agentId) => [
  { assignee: { kind: "agent", agent_id: agentId } },
  { tracker_agent_id: agentId },
];
const writtenAt = (task) => Date.parse(task?.updated_at || "") || 0;
const byNumber = (left, right) => Number(right.number || 0) - Number(left.number || 0);

/** `rows` with each of `others` that it lacks or holds an older copy of. A tie
 *  goes to `others`. */
export function withNewerRows(rows, others) {
  if (!others.length) return rows;
  const merged = new Map(rows.map((task) => [task.id, task]));
  for (const task of others) {
    if (writtenAt(task) >= writtenAt(merged.get(task.id))) merged.set(task.id, task);
  }
  return [...merged.values()].sort(byNumber);
}

function followList({ deviceId, projectId, filters, onChanged }) {
  const params = { project_id: projectId, ...filters };
  const list = { cached: null, published: false, disposed: false };

  async function read(published) {
    const cached = await readTasksQueryCached(deviceId, projectId, params);
    if (list.disposed || !Array.isArray(cached?.value?.tasks)) return;
    list.cached = cached;
    list.published ||= published;
    onChanged();
  }

  const unwatch = subscribeCache(tasksQueryAddress(deviceId, projectId, params), () => void read(true));
  const unregister = registerScopedSync({ deviceId, projectId, scope: projectSyncScope(projectId, filters), queryParams: params });
  void read(false);
  return {
    tasks: () => list.cached?.value.tasks || [],
    /** Whether this list knows at least as much as the project's whole list.
     *  One published since it was followed does: every later change reaches it.
     *  Before that the later read wins. Read orders alone cannot say, because
     *  a deletion in any scope renumbers every other cached list. */
    decides: (whole) => Boolean(list.cached) && (list.published || listAskedAt(list.cached) >= listAskedAt(whole)),
    dispose() { list.disposed = true; unwatch(); unregister(); },
  };
}

export function followAgentTaskLists({ deviceId, projectId, agentId, onChanged }) {
  const lists = filtersFor(agentId).map((filters) => followList({ deviceId, projectId, filters, onChanged }));
  return {
    agentId,
    rows: () => lists.reduce((rows, list) => withNewerRows(rows, list.tasks()), []),
    /** Only both lists together can say a task is no longer this agent's. */
    decides: (whole) => lists.every((list) => list.decides(whole)),
    dispose: () => lists.forEach((list) => list.dispose()),
  };
}
