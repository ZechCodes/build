import { taskSecretText } from "./taskSecretStage.js";

export const hasTaskSecretCoverage = row => Array.isArray(row?.secrets);
export const needsCommentSecrets = row => row?.type === "comment" && !hasTaskSecretCoverage(row);

function frozenRef(ref) {
  const { secret_id, name, scope, ttl_seconds, expires_at } = ref || {};
  if (scope !== "project" || ![secret_id, name].every(taskSecretText)
    || !(ttl_seconds === null || Number.isSafeInteger(ttl_seconds))
    || !(expires_at === null || taskSecretText(expires_at))) {
    throw new Error("Task secret detail contains an invalid reference.");
  }
  return { secret_id, name, scope, ttl_seconds, expires_at };
}

export function taskSecretRefsOf(row) {
  if (!hasTaskSecretCoverage(row) || row.secrets.length > 10) {
    throw new Error("Task secret detail is missing attachment coverage.");
  }
  return row.secrets.map(frozenRef);
}

function coveredOwner(row) {
  return { ...row, secrets: taskSecretRefsOf(row) };
}

export function taskSecretDetailOf(answer, { taskId, projectId }) {
  if (!answer?.task) return answer;
  if (answer.task.id !== taskId || (projectId && answer.task.project_id !== projectId)) {
    throw new Error("Task secret detail belongs to a different task.");
  }
  return { ...answer, task: coveredOwner(answer.task),
    timeline: answer.timeline.map(row => row.type === "comment" ? coveredOwner(row) : row) };
}

export const cachedTaskComments = detail => [
  ...Object.values(detail?.timeline_anchor_pages || {}).flatMap(page => page.timeline || []),
  ...(detail?.timeline || []),
];

export function copyCommentSecrets(timeline = [], fallback = []) {
  const refs = new Map(fallback.filter(row => row?.type === "comment" && hasTaskSecretCoverage(row))
    .map(row => [row.id, row.secrets]));
  const covered = timeline.map(row => needsCommentSecrets(row) && refs.has(row.id) ? { ...row, secrets: refs.get(row.id) } : row);
  return covered.some((row, index) => row !== timeline[index]) ? covered : timeline;
}

/** Comments are immutable. Supplement only the descriptors of exact matches
 * in the held window; the journal retains authority over placement and text. */
export function hydrateTimelineSecrets(held, page) {
  const timeline = copyCommentSecrets(held.timeline, page);
  const anchors = Object.entries(held.timeline_anchor_pages || {}).map(([id, anchor]) => {
    const rows = copyCommentSecrets(anchor.timeline, page);
    return [id, rows === anchor.timeline ? anchor : { ...anchor, timeline: rows }];
  });
  const changed = anchors.some(([id, anchor]) => anchor !== held.timeline_anchor_pages[id]);
  if (timeline === held.timeline && !changed) return held;
  return { ...held, timeline, ...(changed ? { timeline_anchor_pages: Object.fromEntries(anchors) } : {}) };
}
