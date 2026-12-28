// What the task page's Sub-tasks section asks of the bridge (#1228): Mark
// later, Promote, Detach and Add sub-task. Each owns its cache writes; the
// section paints the cache.
//
// A placement is optimistic: the child's row in the parent's scoped list,
// in the project's whole list and in the shared summary changes before the
// call, and a refusal writes back what those lists held. A detached child
// keeps its row with its parent cleared, so the section (which reads
// `childrenOf`) drops it without the list's membership changing under a
// write that does not own membership.
//
// Add sub-task cannot be drawn before the bridge numbers it, so the answer is
// what lands in the lists, at once and before any read confirms it.
//
// Every send rechecks, on the greeting it goes out on, that the bridge has
// sub-tasks: the section is drawn from the cached record, which can be older
// than the machine it is speaking to.

import { readCached } from "./localCache.js";
import { bridgeCapabilities } from "./changeEvents.js";
import { contextFor, whenGreeted } from "./deviceContexts.js";
import { listAskedAt, tasksAddress, tasksQueryAddress, tasksRecord, writeTasksQueryRecord, writeTasksRecord } from "./trackerCache.js";
import { nextTaskRead, noteWritten } from "./taskReadOrder.js";
import { retireTaskContent } from "./taskContentAuthority.js";
import { summaryAddress, writeSummaryTask } from "./taskSummaryCache.js";
import { wrapTaskMutationCall } from "./taskMutationFence.js";

export const SUBTASK_UPDATE = "Build on this machine does not have sub-tasks yet. Update it to arrange them.";
export const SUBTASK_UNAVAILABLE = "This machine is unavailable. Try again when it returns.";

const withParent = (task, parentId) => ({ ...task, links: { ...(task.links || {}), parent_task_id: parentId } });

/** One field a press changes: what it asks, whether a row holds the press's
 *  value (`holds`), and that field as it was on the row before (`was`). */
const laterPlacement = (value) => ({
  params: { later: value },
  holds: (task) => Boolean(task) && (task.later === true) === value,
  was: (_task, before) => ({ later: before.later === true }),
});
const detachPlacement = {
  params: { parent_task_id: null },
  holds: (task) => Boolean(task) && !task.links?.parent_task_id,
  was: (task, before) => ({ links: { ...(task.links || {}), parent_task_id: before.links?.parent_task_id ?? null } }),
};

/** What each press asks, and how the child's row reads once it is asked. */
const PLACEMENTS = Object.freeze({
  later: { ...laterPlacement(true), patch: (task) => ({ ...task, later: true }) },
  promote: { ...laterPlacement(false), patch: (task) => ({ ...task, later: false }) },
  detach: { ...detachPlacement, patch: (task) => withParent(task, null) },
});

export const childListParams = (projectId, parentId) => ({ project_id: projectId, parent_task_id: parentId });

/** Placements update both the project list and the child's parent list.
 * The dashboard supplies no parentId, so it resolves that list from the row. */
export function createSubtaskActions({ deviceId, projectId, parentId = null, call }) {
  const scope = { deviceId, projectId };
  const wholeList = { address: tasksAddress(deviceId, projectId), write: (record) => writeTasksRecord(deviceId, projectId, record) };
  const queryList = (params) => ({ address: tasksQueryAddress(deviceId, projectId, params),
    write: (record) => writeTasksQueryRecord(deviceId, projectId, params, record) });
  const children = (id) => queryList(childListParams(projectId, id));
  // The dashboard can paint either of two project cache records. Resolve
  // the task from the newer one, even on a cold cache with only a query.
  const baseLists = [wholeList, parentId ? children(parentId) : queryList({ project_id: projectId })];

  const readLists = (lists) => Promise.all(lists.map(async (list) => {
    const cached = await readCached(list.address);
    return { ...list, held: cached?.value, askedAt: listAskedAt(cached) };
  }));
  const findIn = (held, taskId) => [...held].sort((a, b) => b.askedAt - a.askedAt)
    .map((list) => list.held?.tasks?.find((task) => task.id === taskId)).find(Boolean);

  /** Every list the child sits in that this device holds, as held now. */
  async function readListsOf(childId) {
    const held = await readLists(baseLists);
    const owner = findIn(held, childId)?.links?.parent_task_id;
    if (!owner || owner === parentId) return held;
    return readLists([...baseLists, children(owner)]);
  }

  /** Write `rowsOf(held)` to every list this device holds, and the summary. */
  function writeLists(held, taskId, rowsOf, summary, as, options) {
    return Promise.all([
      ...held.filter((list) => Array.isArray(list.held?.tasks))
        .map((list) => list.write(tasksRecord(rowsOf(list.held.tasks), list.held.columns, as))),
      summary && writeSummaryTask(scope, summary, as, options),
    ]);
  }

  /** A refusal: re-read the lists and the summary as they are now, and put
   *  back only the placed field, only on a row still holding the placed
   *  value, so a pull or a later accepted placement since then stands. */
  async function putBack(lists, childId, placement, before) {
    const restoredAs = await noteWritten(lists.map((list) => list.address), [childId]);
    const holding = (list) => placement.holds(list.held?.tasks?.find((task) => task.id === childId));
    const current = (await readLists(lists)).filter(holding);
    const restored = (task) => (task.id === childId ? { ...task, ...placement.was(task, before) } : task);
    const summaryTask = (await readCached(summaryAddress(scope, childId)))?.value?.task;
    const summary = placement.holds(summaryTask) ? { id: childId, ...placement.was(summaryTask, before) } : null;
    await writeLists(current, childId, (rows) => retired(rows.map(restored), childId), summary, restoredAs);
  }

  async function send(method, sent) {
    const context = contextFor(deviceId);
    const request = context && await whenGreeted(context, () => {
      if (bridgeCapabilities(deviceId)?.tasks?.subtasks !== true) throw new Error(SUBTASK_UPDATE);
      return call(method, sent);
    });
    if (!request) throw new Error(SUBTASK_UNAVAILABLE);
    const answer = await request.sent;
    if (!request.stands()) throw new Error("This machine's greeting changed while the request was running. Try again.");
    return answer;
  }

  const retired = (rows, taskId) => rows.map((task) => (task.id === taskId ? retireTaskContent(task, "header") : task));

  async function place(childId, action) {
    const placement = PLACEMENTS[action];
    if (!placement) throw new Error(`Unknown placement: ${action}`);
    // A placement changes a field, never membership. In particular, do not
    // advance a stale replica missing this row ahead of the one that has it.
    const held = (await readListsOf(childId)).filter((list) => list.held?.tasks?.some((task) => task.id === childId));
    const child = findIn(held, childId);
    if (!child) throw new Error("This task is not in the list any more.");
    const moved = (rows) => retired(rows.map((task) => (task.id === childId ? placement.patch(task) : task)), childId);
    const addresses = held.map((list) => list.address);
    await writeLists(held, childId, moved, { id: childId, ...placement.patch(child) }, await noteWritten(addresses, [childId]));
    try {
      return await send("tasks.update", { task_id: childId, ...placement.params });
    } catch (error) {
      await putBack(held, childId, placement, child);
      throw error;
    }
  }

  async function add(title) {
    const answer = await send("tasks.create", { project_id: projectId, title, parent_task_id: parentId });
    const task = answer?.task;
    if (!task?.id) return answer;
    const filed = retireTaskContent(withParent(task, task.links?.parent_task_id ?? parentId), "full");
    const filedAs = await nextTaskRead();
    const appended = (rows) => [...rows.filter((row) => row.id !== filed.id), filed];
    await writeLists(await readLists(baseLists), filed.id, appended, filed, filedAs, { fullTask: true });
    return answer;
  }

  return {
    /** Mark later, Promote, or Detach one child: `action` is the row's
     *  `data-subtask-place`. Rejects with the bridge's refusal after putting
     *  the row back. */
    place: (childId, action) => wrapTaskMutationCall(deviceId, "tasks.update", () => place(childId, action),
      { projectId, taskId: childId }),
    add: (title) => wrapTaskMutationCall(deviceId, "tasks.create", () => add(title)),
  };
}
