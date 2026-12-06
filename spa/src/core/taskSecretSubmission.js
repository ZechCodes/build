import { cachedTaskComments, hydrateTimelineSecrets, taskSecretRefsOf } from "./taskSecretCoverage.js";
import { mergeTaskContentRecordsTogether, retireTaskContent } from "./taskContentAuthority.js";
import { taskAddress, taskRecord, tasksAddress, tasksQueryAddress, tasksRecord } from "./trackerCache.js";
import { mergeCachedRecordsTogether } from "./localCache.js";
import { summaryTaskMutation } from "./taskSummaryCache.js";
import { nextTaskRead } from "./taskReadOrder.js";

export const taskSecretMethod = { new_body: "tasks.create", body: "tasks.update", comment: "tasks.comment" };

export const idsOfTaskSecrets = refs => refs?.map(ref => ref.secret_id) ?? null;
export const sameTaskSecretIds = (left, right) => JSON.stringify(left) === JSON.stringify(right);
export const stageRef = entry => ({
  secret_id: entry.secret_id, name: entry.name, scope: "project", ttl_seconds: entry.ttl_seconds, expires_at: null,
});

export async function taskBodyHash(body) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function matchesOwner(owner, { projectId, taskId }) {
  return owner?.project_id === projectId && (!taskId || owner.id === taskId);
}

export function taskSecretAcceptance(target, answer, attempt, identity) {
  const row = target === "comment" ? answer?.comment : answer?.task;
  const refs = taskSecretRefsOf(row);
  const owner = target === "comment" ? answer?.task : row;
  if (!row?.id || !matchesOwner(owner, identity) || !matchesAcceptance(row, target, refs, attempt, identity)) {
    throw new Error("The device returned a different task secret acceptance.");
  }
  return { ...row, secrets: refs };
}

function matchesAcceptance(row, target, refs, attempt, identity) {
  const targetMatches = target === "comment" ? row.task_id === identity.taskId : typeof row.body === "string";
  return targetMatches && sameTaskSecretIds(idsOfTaskSecrets(refs), attempt.params.secret_ids);
}

export function pendingTaskComment(attempt) {
  if (!attempt) return null;
  const { params, localId, refs, createdAt } = attempt;
  return { ...params, type: "comment", id: localId, pending: true, author: { kind: "user" },
    secrets: refs, created_at: createdAt };
}

function acceptedComment(held, row) {
  const existing = cachedTaskComments(held).find(comment => comment.id === row.id);
  if (existing) return hydrateTimelineSecrets(held, [{ ...row, type: "comment" }]);
  return { ...held, timeline: [...(held.timeline || []), { ...row, type: "comment" }] };
}

function acceptedBody(held, row, attempt) {
  const matchesBody = held.task.body === attempt.baseBody;
  const matchesRefs = sameTaskSecretIds(idsOfTaskSecrets(held.task.secrets), attempt.params.expected_secret_ids);
  if (!matchesBody || !matchesRefs) return held;
  return { ...held, task: retireTaskContent({ ...held.task, body: row.body, secrets: row.secrets }, "body") };
}

// Settle the overlay and the authoritative component in the same cache commit.
// The receipt may be older than a task update observed while it was pending.
export function publishTaskSecretDetail(identity, journal, attempt, row, current) {
  const { deviceId, projectId, taskId, target } = identity;
  return mergeTaskContentRecordsTogether({ deviceId, projectId }, [
    taskAddress(deviceId, projectId, taskId), journal,
  ], ([detail, pending]) => {
    const held = detail?.value, record = pending?.value;
    if (!current() || !ownsAttempt(record, attempt)) return null;
    const next = applyAcceptance(held, row, target, attempt);
    return { values: [next, settled(record)], retire: Boolean(next) };
  });
}

function applyAcceptance(held, row, target, attempt) {
  if (!held?.task) return null;
  const next = target === "body" ? acceptedBody(held, row, attempt) : acceptedComment(held, row);
  return next === held ? null : next;
}

const ownsAttempt = (record, attempt) => record?.attempt?.params.operation_id === attempt.params.operation_id;
const settled = record => ({ ...record, draftId: null, attempt: null, refusal: null });

function addAcceptedTask(held, task, read, columns) {
  if (held?.tasks?.some(row => row.id === task.id)) return null;
  return { ...held, ...tasksRecord([...(held?.tasks || []), task], held?.columns || columns, read) };
}

function acceptCreatedTask(records, { attempt, task, current, queryAddresses, read, columns, summary }) {
  const [pending, existing, list] = records;
  if (!current() || !ownsAttempt(pending?.value, attempt)) return null;
  const summaryRecords = records.slice(3 + queryAddresses.length);
  const heldTask = existing?.value?.task;
  const known = heldTask ?? findCreatedTask(list, task.id) ?? task;
  return [
    settled(pending.value), heldTask ? null : taskRecord(task, []),
    addAcceptedTask(list?.value, known, read, columns),
    ...queryAddresses.map(() => addAcceptedTask(records[3]?.value, known, read, columns)),
    ...createSummaryUpdate(summaryRecords, summary),
  ];
}

const findCreatedTask = (list, id) => list?.value?.tasks?.find(task => task.id === id);

function createSummaryUpdate(records, summary) {
  return records[0]?.value?.task ? records.map(() => null) : summary.reduce(records);
}

export async function publishTaskSecretCreate(scope, journal, attempt, row, current, { columns = [], query } = {}) {
  const { deviceId, projectId } = scope;
  const read = await nextTaskRead();
  const task = retireTaskContent(row, "full");
  const detail = taskAddress(deviceId, projectId, task.id);
  const catalogue = tasksAddress(deviceId, projectId);
  const queryAddresses = query ? [tasksQueryAddress(deviceId, projectId, query)] : [];
  const summary = summaryTaskMutation(scope, task, read, { fullTask: true, accept: current });
  return mergeCachedRecordsTogether([journal, detail, catalogue, ...queryAddresses, ...summary.addresses],
    records => acceptCreatedTask(records, { attempt, task, current, queryAddresses, read, columns, summary }));
}
