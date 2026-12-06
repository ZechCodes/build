import { captureCachedRecord, mergeCachedRecordsTogether, recordWriteOf } from "./localCache.js";
import { taskSecretSelector } from "./taskSecretStage.js";

export const taskSecretAuditAddress = (deviceId, { projectId, accountId }, id) =>
  ({ deviceId, entityId: projectId, kind: "task-secret-audit", sub: JSON.stringify([accountId, id]) });

const auditText = value => typeof value === "string" && value.length > 0 && value.length <= 256;
const auditCursor = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,1024}$/.test(value);

function auditRow(row, secretId, projectId) {
  if (row?.secret_id !== secretId || row.project_id !== projectId) return null;
  const { sequence, actor_id, actor_kind, occurred_at, outcome } = row;
  if (![sequence, occurred_at].every(Number.isSafeInteger) || ![actor_id, actor_kind, outcome].every(auditText)) return null;
  return { sequence, actor_id, actor_kind, occurred_at, outcome };
}

function decodePage(answer, secretId, projectId) {
  const events = answer?.events?.map?.(row => auditRow(row, secretId, projectId));
  if (!events || events.some(row => !row) || !(answer.next === null || auditCursor(answer.next))) {
    throw new Error("The secret audit page is invalid.");
  }
  return { events, next: answer.next };
}

function accumulate(held, page, after) {
  if (!after) return page;
  if (held?.next !== after) return null;
  const events = new Map([...held.events, ...page.events].map(row => [row.sequence, row]));
  return { events: [...events.values()], next: page.next };
}

export async function loadTaskSecretAudit({ address, projectId, secretId, after, call, assertCurrent, current }) {
  assertCurrent();
  const baseline = await captureCachedRecord(address);
  if (!baseline || (after && baseline.value?.next !== after)) return;
  assertCurrent();
  const answer = await call("secrets.audit", {
    scope: taskSecretSelector(projectId), secret_id: secretId, after: after || 0, limit: 50,
  }, { assertCurrent });
  assertCurrent();
  const page = decodePage(answer, secretId, projectId);
  if (page.next && page.next === after) throw new Error("The secret audit page did not advance.");
  await mergeCachedRecordsTogether([address], ([held]) => {
    if (!current() || recordWriteOf(held) !== recordWriteOf(baseline)) return null;
    return [accumulate(held.value, page, after)];
  });
}
