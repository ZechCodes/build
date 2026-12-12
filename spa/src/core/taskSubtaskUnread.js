import { countsInTotals } from "./taskUnread.js";
import { parentIdOf } from "./trackerSubtaskProgress.js";

/** Linked reviews have a stage chip, outside the Sub-tasks dialog's rows. */
export const isReviewChild = (task) => Boolean(task?.review_summary || task?.legacy_review);

function collectBranch(child, childrenByParent, seen) {
  const branch = [];
  const pending = [child];
  while (pending.length) {
    const task = pending.pop();
    if (seen.has(task.id)) continue;
    seen.add(task.id);
    branch.push(task);
    for (const nested of childrenByParent.get(task.id) || []) pending.push(nested);
  }
  return branch;
}

/** Every reachable sub-task belongs to the direct child whose row leads to it. */
export function subtaskBranches(parentId, tasks) {
  const childrenByParent = new Map();
  for (const task of tasks) {
    const parent = parentIdOf(task);
    if (!parent || isReviewChild(task)) continue;
    if (!childrenByParent.has(parent)) childrenByParent.set(parent, []);
    childrenByParent.get(parent).push(task);
  }
  const seen = new Set([parentId]);
  const branches = new Map();
  for (const child of childrenByParent.get(parentId) || []) {
    if (!seen.has(child.id)) branches.set(child.id, collectBranch(child, childrenByParent, seen));
  }
  return branches;
}

export const branchUnreadSources = (branch, unreadOf) =>
  branch.filter(countsInTotals).map((task) => ({ task, total: unreadOf(task) }));

export const sumUnread = (sources) => sources.reduce((total, source) => total + source.total, 0);
