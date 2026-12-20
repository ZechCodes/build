// A draft owns the metadata needed to recover staged uploads. The password
// value is consumed by the sealer, and the envelope only goes to secrets.create.
import { sealSecretUpload } from "@build/secure-transport";
import { ApiError } from "./bridgeApi/v1/index.js";
import { readUiRecord, subscribeUiRecords, updateUiRecord } from "./localUiStore.js";
import { validSecretName, secretTtlSeconds } from "./secretComposer.js";
import { secretMetadataOf } from "./secretMetadataCache.js";
import { taskSecretSelector, taskSecretStageOf, taskSecretText, taskSecretUuid } from "./taskSecretStage.js";
import { TASK_SECRET_UPDATE_REQUIRED, taskSecretsAvailable } from "./taskSecretSupport.js";

const EMPTY = Object.freeze({ entries: [], pending: [], revocations: {} });
const stageUnresolved = () => new ApiError("stage_unresolved", "The secret upload could not be confirmed.");
const stageMismatch = () => new ApiError("stage_mismatch", "The secret upload returned different metadata.");
const staleDraft = () => new ApiError("stale_task_draft", "The task draft changed.");
const uuid = () => crypto.randomUUID();
// A same-opening lookup can overtake the accepted upload on another lane.
const uploadOpenings = new Map();

function draftIdentity({ accountId, deviceId, projectId, formId, draftId, target, taskId } = {}) {
  return [accountId, deviceId, projectId, formId, draftId, target, taskId ?? null];
}

function operationScope({ projectId, draftId, target, taskId }) {
  return taskSecretStageOf({
    kind: "task", project_id: projectId, target, draft_id: draftId, ...(taskId == null ? {} : { task_id: taskId }),
  });
}

function sameUpload(entry, request, scope) {
  return entry.request_id === request.request_id && entry.name === request.name
    && entry.ttl_seconds === request.ttl_seconds && JSON.stringify(entry.scope) === JSON.stringify(scope);
}

function matchesMetadata(raw, scope) {
  let entry;
  try { entry = secretMetadataOf(raw); }
  catch { throw stageMismatch(); }
  if (JSON.stringify(entry.scope) !== JSON.stringify(scope)) throw stageMismatch();
  return entry;
}

function reserveUpload(held, request) {
  const occupied = [...held.entries, ...held.pending];
  if (occupied.length >= 10) throw new ApiError("invalid_params", "A task body or comment can have up to ten secrets.");
  if (occupied.some(entry => entry.name === request.name || entry.request_id === request.request_id)) {
    throw new ApiError("conflict", "This draft already has a secret or pending upload with that name.");
  }
  return { ...held, pending: [...held.pending, request] };
}

/** Bind one mounted form. currentIdentity must return null when that form has
 * been retired. The same identity can reopen the metadata journal after reload. */
export function createTaskSecretDraftService({
  identity, currentIdentity, greeting, call, deviceTransportPublicKey, metadata,
  sealUpload = sealSecretUpload, createRequestId = uuid, createOperationId = uuid, cachedSupport = () => false,
}) {
  const { deviceId, accountId, projectId, draftId, target, formId } = identity;
  const scope = operationScope(identity);
  if (!scope || ![accountId, deviceId, formId].every(taskSecretText)) throw staleDraft();
  const identityKey = JSON.stringify(draftIdentity(identity));
  const address = { deviceId, entityId: projectId, kind: "ui-task-secret-draft", sub: identityKey };
  const projectScope = { projectId, accountId, taskAttachments: true };
  const grant = Object.freeze({ scope: "project", project_id: projectId });

  let disposed = false;
  const current = () => !disposed && JSON.stringify(draftIdentity(currentIdentity() ?? undefined)) === identityKey;
  const read = async () => (await readUiRecord(address))?.value || EMPTY;

  function assertCurrent() {
    if (!current()) throw staleDraft();
  }

  function requireGreeting() {
    assertCurrent();
    const accepted = greeting();
    if (!accepted?.current() || !taskSecretsAvailable(accepted.capabilities, target)) {
      throw new ApiError("unknown_method", TASK_SECRET_UPDATE_REQUIRED);
    }
    const guard = () => {
      assertCurrent();
      if (!accepted.current()) throw new ApiError("scope_ended", "The device greeting changed.");
    };
    return Object.assign(guard, { openingCurrent: accepted.current });
  }

  async function update(updateDraft, guard) {
    guard();
    let failure;
    const written = await updateUiRecord(address, value => {
      try { return updateDraft(value || EMPTY); }
      catch (error) { failure = error; return value || EMPTY; }
    }, () => {
      try { guard(); return true; }
      catch { return false; }
    });
    guard();
    if (failure) throw failure;
    if (!written) throw new ApiError("draft_unavailable", "The task secret draft could not be saved.");
  }

  function uploadKey(request) {
    return JSON.stringify([identityKey, request.request_id]);
  }

  async function finishUpload(request, entry, guard) {
    await update(held => {
      const pending = held.pending.filter(item => item.request_id !== request.request_id);
      if (pending.length === held.pending.length) return held;
      const entries = entry?.status === "staged" ? [...held.entries, entry] : held.entries;
      return { ...held, pending, entries };
    }, guard);
    uploadOpenings.delete(uploadKey(request));
  }

  async function stageAccepted(request, raw, guard) {
    guard();
    const entry = matchesMetadata(raw, scope);
    if (!sameUpload(entry, request, scope)) throw stageMismatch();
    try {
      await finishUpload(request, entry, guard);
      await metadata?.upsert(entry, projectScope, { current: guardIsCurrent(guard) });
    } catch {
      guard();
      throw stageUnresolved();
    }
    guard();
    return entry;
  }

  async function lookup(request, guard, mayRelease) {
    let page;
    try {
      page = await call("secrets.list", {
        scope: { ...taskSecretSelector(projectId), task_stage: scope },
        request_ids: [request.request_id], limit: 1,
      }, { assertCurrent: guard });
    } catch {
      guard();
      throw stageUnresolved();
    }
    guard();
    if (!Array.isArray(page?.secrets) || page.secrets.length > 1 || page.next !== null) throw stageMismatch();
    if (page.secrets.length) return stageAccepted(request, page.secrets[0], guard);
    if (mayRelease) await finishUpload(request, null, guard);
    return null;
  }

  async function dispatchUpload(request, envelope, guard) {
    let raw;
    try {
      raw = await call("secrets.create", { ...request, scope, grant, sealed_payload: envelope }, { assertCurrent: guard });
    } catch (error) {
      guard();
      if (error?.uncertain !== false) {
        const resolved = await lookup(request, guard, false);
        if (resolved) return resolved;
        throw stageUnresolved();
      }
      await finishUpload(request, null, guard);
      throw new ApiError("stage_refused", "The device refused the secret upload.");
    }
    return stageAccepted(request, raw, guard);
  }

  async function retryUpload(request, guard) {
    const held = await read();
    guard();
    const entry = held.entries.find(item => item.request_id === request.request_id);
    if (entry && sameUpload(entry, request, scope)) return entry;
    if (!held.pending.some(item => item.request_id === request.request_id)) return null;
    const mayRelease = !uploadOpenings.get(uploadKey(request))?.();
    const recovered = await lookup(request, guard, mayRelease);
    if (!recovered && !mayRelease) throw stageUnresolved();
    return recovered;
  }

  async function stage(input) {
    try {
      const guard = requireGreeting();
      const request = stageRequest(input, deviceId, createRequestId);
      const recovered = input.retry ? await retryUpload(request, guard) : null;
      if (recovered) return recovered;
      if (!input.value) return null;
      return await createUpload(request, input, guard);
    } finally {
      input.value = "";
      input.clearValue?.();
    }
  }

  async function createUpload(request, input, guard) {
    const key = deviceTransportPublicKey();
    let value = input.value;
    input.value = "";
    let envelope;
    try {
      const sealing = sealUpload({
        deviceTransportPublicKeyB64: key,
        context: { ...request, grant, stage: scope },
        value,
      });
      value = "";
      envelope = await sealing;
    } catch {
      throw new ApiError("stage_unavailable", "The secret upload could not be prepared.");
    } finally {
      value = "";
    }
    const stillPaired = () => {
      guard();
      if (deviceTransportPublicKey() !== key) throw staleDraft();
    };
    await update(held => {
      const reserved = reserveUpload(held, request);
      uploadOpenings.set(uploadKey(request), guard.openingCurrent);
      return reserved;
    }, stillPaired);
    return dispatchUpload(request, envelope, stillPaired);
  }

  async function reconcile() {
    const guard = requireGreeting();
    const { pending, revocations } = await read();
    for (const request of pending) {
      guard();
      await lookup(request, guard, !uploadOpenings.get(uploadKey(request))?.());
    }
    for (const id of Object.keys(revocations)) await remove(id);
  }

  async function remove(secretId) {
    const guard = requireGreeting();
    const { entries } = await read();
    if (!entries.some(entry => entry.secret_id === secretId)) return null;
    await update(held => ({
      ...held, revocations: { ...held.revocations, [secretId]: held.revocations[secretId] ?? createOperationId() },
    }), guard);
    const operationId = (await read()).revocations[secretId];
    guard();
    if (!operationId) return null;
    const entry = await revokeStage(secretId, operationId, guard);
    await update(held => {
      const { [secretId]: _finished, ...revocations } = held.revocations;
      return { ...held, revocations, entries: held.entries.filter(item => item.secret_id !== secretId) };
    }, guard);
    await metadata?.upsert(entry, projectScope, { current: guardIsCurrent(guard) });
    guard();
    return entry;
  }

  async function revokeStage(secretId, operationId, guard) {
    let raw;
    try {
      raw = await call("secrets.revoke", {
        scope: taskSecretSelector(projectId), secret_id: secretId, operation_id: operationId,
      }, { assertCurrent: guard });
    } catch {
      guard();
      throw new ApiError("revoke_unresolved", "The secret revocation could not be confirmed.");
    }
    const entry = matchesMetadata(raw, scope);
    if (entry.secret_id !== secretId || !["revoked", "expired"].includes(entry.status)) throw stageMismatch();
    return entry;
  }

  async function entries() {
    if (!current() || cachedSupport() !== true) return [];
    const held = await read();
    return current() ? held.entries : [];
  }

  // A submit caller must retain its own immutable operation intent. In
  // particular it must reconcile that receipt before trying to revoke a stage.
  async function submission() {
    assertCurrent();
    const { entries: staged, pending, revocations } = await read();
    assertCurrent();
    if (pending.length || Object.keys(revocations).length) throw stageUnresolved();
    return { secret_ids: staged.map(entry => entry.secret_id), draft_id: draftId };
  }

  async function snapshot() {
    assertCurrent();
    const held = await read();
    assertCurrent();
    return { entries: held.entries, unresolved: held.pending.length > 0 || Object.keys(held.revocations).length > 0 };
  }

  const clear = (guard = assertCurrent) => update(() => EMPTY, guard);

  return Object.freeze({ stage, reconcile, entries, remove, submission, assertCurrent, snapshot, clear,
    subscribe: listener => subscribeUiRecords(address, () => { if (current()) listener(); }),
    dispose() { disposed = true; },
  });
}

const guardIsCurrent = guard => () => {
  try { guard(); return true; }
  catch { return false; }
};

function stageRequest({ name, scope = "project", ttlSeconds = null, requestId }, deviceId, createRequestId) {
  if (scope !== "project" || !validSecretName(name) || typeof name !== "string") {
    throw new ApiError("invalid_params", "Choose a valid project secret name.");
  }
  const ttl = ttlSeconds === null ? null : secretTtlSeconds(String(ttlSeconds), "");
  requestId ??= createRequestId();
  if (!taskSecretUuid(requestId)) throw stageUnresolved();
  return { request_id: requestId, device_id: deviceId, creator: "device_user", name, ttl_seconds: ttl };
}
