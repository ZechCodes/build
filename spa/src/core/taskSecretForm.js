import { App } from "../appState.js";
import { authenticatedAccountId } from "./accountIdentity.js";
import { onBridgeGreeted } from "./changeEvents.js";
import { captureDeviceGreeting, contextFor, knownDeviceContext } from "./deviceContexts.js";
import { mergeCachedAtomically, readCached, subscribeCache } from "./localCache.js";
import { openSecretModal, secretChipsHtml } from "./secretComposer.js";
import { readSecretSupport, secretSupportAddress } from "./secretSupport.js";
import { taskSecretDraftFor } from "./taskSecretDraftRuntime.js";
import { idsOfTaskSecrets, publishTaskSecretCreate, publishTaskSecretDetail, stageRef, taskBodyHash,
  taskSecretAcceptance, taskSecretMethod } from "./taskSecretSubmission.js";
import { TASK_SECRET_UPDATE_REQUIRED, taskSecretsAvailable } from "./taskSecretSupport.js";
import { messageOf } from "./text.js";

const empty = { draftId: null, attempt: null, refusal: null };
const emptyDraft = { entries: [], unresolved: false };
const unresolved = "The task write could not be confirmed. Retry to check its result.";
const waitingForDevice = "Waiting for the device to confirm this task write.";
const unsupported = () => new Error(TASK_SECRET_UPDATE_REQUIRED);
const stale = () => new Error("The task draft changed.");
const lockQueues = new Map();

export const taskSecretFormAddress = ({ accountId, deviceId, projectId, taskId, target }) =>
  ({ deviceId, entityId: projectId, kind: "task-secret-form", sub: JSON.stringify([accountId, target, taskId ?? null]) });

function exclusive(address, work) {
  const key = `build.taskSecretForm:${JSON.stringify(address)}`;
  if (globalThis.navigator?.locks) return navigator.locks.request(key, work);
  const run = (lockQueues.get(key) || Promise.resolve()).then(work);
  const tail = run.catch(() => {});
  lockQueues.set(key, tail);
  void tail.then(() => { if (lockQueues.get(key) === tail) lockQueues.delete(key); });
  return run;
}

/** A mounted form and its cache journal. This uses the task receipt UUID in
 * the method payload. Ordinary comments keep their independent write journal. */
export function mountTaskSecretForm({ deviceId, projectId, taskId, target, call, onChange,
  onAccepted = () => {}, createList = () => ({}), eligible = () => true }) {
  const accountId = authenticatedAccountId(), epoch = App.accountEpoch;
  const identity = { accountId, deviceId, projectId, taskId, target };
  const address = taskSecretFormAddress(identity), formId = `${target}-form`;
  let disposed = false, running = false, supported = false, record = empty, draft = emptyDraft;
  let service = null, stopDraft, boundId, modal, readSerial = 0, error = "";
  const active = () => Boolean(accountId) && !disposed && epoch === App.accountEpoch && accountId === authenticatedAccountId();
  const context = () => active() && (contextFor(deviceId) || knownDeviceContext(deviceId));
  const publish = () => { if (active()) onChange(); };
  const read = async () => (await readCached(address))?.value || empty;

  function bind(draftId) {
    if (boundId === draftId && (service || !draftId)) return;
    stopDraft?.();
    service?.dispose();
    boundId = draftId;
    service = draftId ? taskSecretDraftFor(context(), {
      cachedSupport: () => supported,
      readForm: () => active() && boundId === draftId ? { ...identity, draftId, formId } : null,
    }) : null;
    stopDraft = service?.subscribe(() => { void sync().catch(() => {}); });
  }

  async function sync() {
    if (!active()) return;
    const serial = ++readSerial;
    const [next, cached] = await Promise.all([read(), readSecretSupport(deviceId)]);
    if (!active() || serial !== readSerial) return;
    bind(next.draftId);
    const staged = service ? await service.snapshot() : emptyDraft;
    if (!active() || serial !== readSerial) return;
    supported = target === "body" ? cached.taskBodyAttachments : cached.taskAttachments;
    record = next;
    draft = staged;
    publish();
  }

  function change(update, current = active) {
    return mergeCachedAtomically(address, held => current() ? update(held || empty) : null, { reportCommit: true });
  }

  function wireGuard() {
    const opening = captureDeviceGreeting(context(), { allowLegacy: true });
    const current = () => active() && opening?.current();
    if (!current()) return null;
    if (!taskSecretsAvailable(opening.capabilities, target)) throw unsupported();
    return { current, assertCurrent() { if (!current()) throw stale(); } };
  }

  async function run(work) {
    if (!active() || running) throw stale();
    running = true;
    error = "";
    publish();
    try {
      return await exclusive(address, async () => {
        if (!active()) throw stale();
        return work();
      });
    } catch (failure) {
      error = messageOf(failure);
      throw failure;
    } finally {
      running = false;
      await sync().catch(() => {});
    }
  }

  async function ensureDraft(held) {
    const draftId = held.draftId || crypto.randomUUID();
    if (!held.draftId && !await change(row => row.draftId ? null : { ...row, draftId })) throw stale();
    bind(draftId);
    if (!service) throw stale();
  }

  async function stage(input) {
    return run(async () => {
      const held = await read();
      if (!eligible() || held.attempt) throw stale();
      await ensureDraft(held);
      if (!input.value) return null;
      return service.stage(input);
    }).finally(() => { input.value = ""; });
  }

  async function discard() {
    return run(async () => {
      const held = await read();
      if (held.attempt) throw new Error(unresolved);
      bind(held.draftId);
      requireDraftService(held);
      if (service) {
        const staged = await service.snapshot();
        for (const entry of staged.entries) await service.remove(entry.secret_id);
        await service.submission();
        await service.clear();
      }
      if (held.draftId) await change(row => row.draftId === held.draftId ? empty : null);
    });
  }

  function requireDraftService(held) {
    if (held.draftId && !service) throw stale();
  }

  async function removeStage(id, draftId) {
    const held = await read();
    if (held.attempt || held.draftId !== draftId) throw stale();
    bind(held.draftId);
    requireDraftService(held);
    return service.remove(id);
  }

  async function promote(attempt, answer, guard) {
    const row = taskSecretAcceptance(target, answer, attempt, identity);
    guard.assertCurrent();
    await service.clear(guard.assertCurrent);
    const published = target === "new_body"
      ? await publishTaskSecretCreate(identity, address, attempt, row, guard.current, createList(row))
      : await publishTaskSecretDetail(identity, address, attempt, row, guard.current);
    if (!published) throw stale();
    await sync();
    if (guard.current()) await Promise.resolve(onAccepted(answer, attempt, guard.current)).catch(() => {});
    return answer;
  }

  async function refuse(attempt, failure, current) {
    await change(held => held.attempt?.localId === attempt.localId
      ? { ...held, attempt: null, refusal: { attempt, message: messageOf(failure) } } : null, current);
    throw failure;
  }

  async function noteDispatch(attempt, guard) {
    if (attempt.transportAttempted) return;
    const mark = held => held.attempt?.localId === attempt.localId
      ? { ...held, attempt: { ...attempt, transportAttempted: true } } : null;
    if (!await change(mark, guard.current)) throw stale();
  }

  async function dispatch(attempt, guard) {
    if (!guard) throw new Error(waitingForDevice);
    await noteDispatch(attempt, guard);
    guard.assertCurrent();
    let answer;
    try {
      answer = await call(taskSecretMethod[target], attempt.params, { assertCurrent: guard.assertCurrent });
    } catch (failure) {
      if (!guard.current()) throw stale();
      if (definitivelyRefused(failure, attempt.transportAttempted)) return refuse(attempt, failure, guard.current);
      throw new Error(unresolved);
    }
    guard.assertCurrent();
    return promote(attempt, answer, guard);
  }

  async function attemptFor(params, { base, retained, formDraft }, staged) {
    const added = staged.entries.map(stageRef);
    const refs = [...(retained ?? base?.refs ?? []), ...added];
    validateRefs(refs);
    const operationId = crypto.randomUUID();
    const preconditions = base ? { expected_body_hash: await taskBodyHash(base.body),
      expected_secret_ids: idsOfTaskSecrets(base.refs) } : {};
    return {
      localId: `pending-${operationId}`, createdAt: new Date().toISOString(), refs, baseBody: base?.body, baseRefs: base?.refs, formDraft,
      params: {
        ...structuredClone(params), ...(taskId ? { task_id: taskId } : {}), ...preconditions,
        secret_ids: idsOfTaskSecrets(refs), draft_id: boundId, operation_id: operationId,
      },
    };
  }

  async function recordAttempt(attempt) {
    const reserve = row => !row.attempt && row.draftId === boundId ? { ...row, attempt, refusal: null } : null;
    if (!await change(reserve)) throw stale();
    await sync();
  }

  async function stagedFor(held) {
    bind(held.draftId);
    requireDraftService(held);
    const staged = service ? await service.snapshot() : emptyDraft;
    if (staged.unresolved) await service.submission();
    return staged;
  }

  async function submitHeld(params, options, expectedDraft) {
    const { base, retained } = options;
    const held = await read();
    if (expectedDraft && held.draftId !== expectedDraft) throw stale();
    if (held.attempt) return replay(held);
    const staged = await stagedFor(held);
    if (!staged.entries.length && retained === undefined) return null;
    if (base && !Array.isArray(base.refs)) throw new Error("Refresh the task body before changing its secret attachments.");
    if (!eligible()) throw stale();
    const guard = wireGuard();
    await ensureDraft(held);
    const attempt = await attemptFor(params, options, staged);
    await recordAttempt(attempt);
    return dispatch(attempt, guard);
  }

  async function submit(params, options = {}) {
    if (!accountId) return null;
    const expectedDraft = record.draftId;
    await ready;
    return run(() => submitHeld(params, options, expectedDraft));
  }

  function replay(held) {
    bind(held.draftId);
    if (!service) throw stale();
    let guard;
    try { guard = wireGuard(); }
    catch (failure) {
      if (!held.attempt.transportAttempted) return refuse(held.attempt, failure, active);
      throw failure;
    }
    return dispatch(held.attempt, guard);
  }

  function recover() {
    if (!active() || running) return;
    void read().then(held => {
      if (!active() || running || !held.draftId) return;
      return run(async () => {
        const current = await read();
        if (current.attempt) return replay(current);
        bind(current.draftId);
        if ((await service?.snapshot())?.unresolved) await service.reconcile();
      });
    }).catch(() => {});
  }

  const ready = sync().then(recover).catch(() => {});
  const stopCache = accountId ? subscribeCache(address, () => { void sync().catch(() => {}); }) : null;
  const stopSupport = accountId ? subscribeCache(secretSupportAddress(deviceId), () => { void sync().catch(() => {}); }) : null;
  const stopGreeting = accountId ? onBridgeGreeted(id => { if (id === deviceId) recover(); }) : null;

  const attachable = () => active() && supported && eligible() && !running && !record.attempt;
  function open() {
    if (attachable() && !modal?.active) modal = openSecretModal({ mode: "task", scope: "project", stage, entries: () => draft.entries });
  }

  function wireChips(root, removeSaved) {
    for (const button of root.querySelectorAll("[data-secret-remove]")) {
      button.disabled = running || Boolean(record.attempt);
      button.onclick = () => {
        const id = button.dataset.secretRemove;
        if (draft.entries.some(entry => entry.secret_id === id)) {
          const draftId = record.draftId;
          void run(() => removeStage(id, draftId)).catch(() => {});
        } else removeSaved?.(id);
      };
    }
  }

  function wireStatus(root, { showError = true } = {}) {
    const status = root.querySelector("[data-task-secret-form-status]");
    const retry = root.querySelector("[data-task-secret-retry]");
    const text = showError ? statusText() : "";
    if (status.textContent !== text) status.textContent = text;
    status.hidden = !text;
    retry.hidden = running || !(record.attempt || draft.unresolved);
    retry.onclick = recover;
  }

  function statusText() {
    return error || record.refusal?.message || (draft.unresolved ? "Waiting to confirm the secret upload or removal." : "");
  }

  return {
    attachable, open, submit, discard, wireChips, wireStatus, recover,
    // A detached comment cannot inspect staged entries through a disposed
    // form. The saved binding is the conservative check before a plain send.
    hasSavedDraft: async () => Boolean(accountId && (await read()).draftId),
    busy: () => running,
    closeModal: () => modal?.dispose(),
    hasContent: () => Boolean(record.attempt || draft.unresolved || draft.entries.length),
    pending: () => active() ? record.attempt : null,
    refused: () => active() ? record.refusal?.attempt : null,
    chipsHtml: () => active() ? secretChipsHtml(draft.entries) : "",
    dispose() {
      disposed = true;
      modal?.dispose();
      service?.dispose();
      stopDraft?.(); stopCache?.(); stopSupport?.(); stopGreeting?.();
    },
  };
}

function validateRefs(refs) {
  if (refs.length > 10 || new Set(refs.map(ref => ref.name)).size !== refs.length) {
    throw new Error("Use up to ten secrets with distinct names.");
  }
}

function definitivelyRefused(error, replay) {
  if (error?.uncertain !== false) return false;
  if (!replay) return true;
  if (error.retryable || ["unknown_method", "unsupported", "unsupported_feature", "scope_ended", "project_archived"].includes(error.code)) return false;
  return error.bridgeRefusal === true || error.cause?.bridgeRefusal === true
    || ["invalid_params", "stale_body", "stale_secret_refs", "conflict"].includes(error.code);
}
