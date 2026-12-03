import { secretMetadataOf } from "./secretMetadataCache.js";
import { recordSecretRevocation } from "./secretMetadataRecords.js";
import { taskSecretSelector } from "./taskSecretStage.js";
import { isTransientTransportError } from "./transientRead.js";

export const taskSecretCanRevoke = entry => ["available", "unavailable"].includes(entry?.status);

async function begin(address, secretId, current) {
  const attemptId = crypto.randomUUID();
  let operation;
  const committed = await recordSecretRevocation(address, held => {
    const entry = held.secrets.find(row => row.secret_id === secretId);
    const pending = held.pendingRevocations?.[secretId];
    if (pending ? !pending.retry : !taskSecretCanRevoke(entry)) return null;
    operation = { id: pending?.id ?? attemptId, attemptId, retry: false };
    return { ...held, pendingRevocations: { ...held.pendingRevocations, [secretId]: operation } };
  }, current);
  return committed ? operation : null;
}

function settle(address, secretId, operation, { entry, retry, current }) {
  return recordSecretRevocation(address, (held, update) => {
    const { [secretId]: pending, ...rest } = held.pendingRevocations || {};
    if (pending?.attemptId !== operation.attemptId) return null;
    if (retry) rest[secretId] = { ...pending, retry: true };
    return { ...(entry ? update(entry) : held), pendingRevocations: rest };
  }, current);
}

function acceptedRevoke(answer, scope, secretId) {
  const entry = secretMetadataOf(answer);
  if (entry.secret_id !== secretId || entry.scope.kind !== "task" || entry.scope.project_id !== scope.projectId
    || !["revoked", "expired"].includes(entry.status)) {
    throw new Error("The secret revocation could not be confirmed.");
  }
  return entry;
}

// In-flight calls owned by this tab keep their disabled state across mounts.
const busy = new Set();
const changeKey = (address, id) => JSON.stringify([address, id]);

export function recoverTaskSecretRevocations(address, current) {
  return recordSecretRevocation(address, held => {
    const abandoned = Object.entries(held.pendingRevocations || {})
      .filter(([id, pending]) => !pending.retry && !busy.has(changeKey(address, id)));
    if (!abandoned.length) return null;
    const retryable = Object.fromEntries(abandoned.map(([id, pending]) => [id, { ...pending, retry: true }]));
    return { ...held, pendingRevocations: { ...held.pendingRevocations, ...retryable } };
  }, current);
}

async function dispatchRevoke({ address, scope, secretId, call, current, assertCurrent, replyCurrent }, operation) {
  let sent = false, answered = false;
  try {
    assertCurrent();
    sent = true;
    const raw = await call("secrets.revoke", {
      scope: taskSecretSelector(scope.projectId), secret_id: secretId, operation_id: operation.id,
    }, { assertCurrent });
    answered = true;
    assertCurrent();
    const entry = acceptedRevoke(raw, scope, secretId);
    await settle(address, secretId, operation, { entry, current: replyCurrent });
  } catch (error) {
    const retry = answered || (sent ? isTransientTransportError(error) || !replyCurrent() : operation.id !== operation.attemptId);
    await settle(address, secretId, operation, { retry, current });
    throw error;
  }
}

// Save an operation ID beside the authoritative entries before dispatch.
export async function revokeTaskSecret(options) {
  const { address, secretId, current } = options;
  const key = changeKey(address, secretId);
  if (busy.has(key)) return;
  busy.add(key);
  try {
    const operation = await begin(address, secretId, current);
    if (operation) await dispatchRevoke(options, operation);
  } finally {
    busy.delete(key);
  }
}
