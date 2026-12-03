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

// A live visit suppresses repeat clicks. A new visit can replay a retired
// visit’s operation ID even while the old reply is still outstanding.
const busy = new Map();
const changeKey = (address, id) => JSON.stringify([address, id]);

export function recoverTaskSecretRevocations(address, current) {
  return recordSecretRevocation(address, held => {
    const abandoned = Object.entries(held.pendingRevocations || {})
      .filter(([id, pending]) => !pending.retry && !busy.get(changeKey(address, id))?.());
    if (!abandoned.length) return null;
    const retryable = Object.fromEntries(abandoned.map(([id, pending]) => [id, { ...pending, retry: true }]));
    return { ...held, pendingRevocations: { ...held.pendingRevocations, ...retryable } };
  }, current);
}

function needsRevokeReplay({ answered, sent }, error, operation) {
  if (answered) return true;
  if (!sent) return operation.id !== operation.attemptId;
  return isTransientTransportError(error) || error?.code === "scope_ended";
}

async function dispatchRevoke({ address, scope, secretId, call, current, sameAccount, assertCurrent, replyCurrent }, operation) {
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
    const retry = needsRevokeReplay({ answered, sent }, error, operation);
    // A definitive refusal still owns its own overlay after the task page closes.
    await settle(address, secretId, operation, { retry, current: retry ? current : sameAccount });
    throw error;
  }
}

// Save an operation ID beside the authoritative entries before dispatch.
export async function revokeTaskSecret(options) {
  const { address, secretId, current } = options;
  const key = changeKey(address, secretId);
  if (busy.get(key)?.()) return;
  busy.set(key, current);
  try {
    const operation = await begin(address, secretId, current);
    if (operation) await dispatchRevoke(options, operation);
  } finally {
    if (busy.get(key) === current) busy.delete(key);
  }
}
