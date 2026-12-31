import { App } from "../appState.js";
import { authenticatedAccountId } from "./accountIdentity.js";
import { captureDeviceGreeting, contextFor, knownDeviceContext, onDeviceStateChanged } from "./deviceContexts.js";
import { readCached, subscribeCache } from "./localCache.js";
import { secretMetadataAddress } from "./secretMetadataCache.js";
import { readSecretSupport, secretSupportAddress } from "./secretSupport.js";
import { loadTaskSecretAudit, taskSecretAuditAddress } from "./taskSecretAudit.js";
import { recoverTaskSecretRevocations, revokeTaskSecret } from "./taskSecretRevocation.js";
import { TASK_SECRET_UPDATE_REQUIRED, taskSecretsAvailable } from "./taskSecretSupport.js";
import { deviceOfflineMark, messageOf } from "./text.js";

const empty = { entries: new Map(), pending: {}, supported: false, hidden: true };

function pageModel(projectId, metadata, supported, audit, auditId, error) {
  const matches = entry => entry?.scope?.kind === "task" && entry.scope.project_id === projectId
    && entry.grant?.scope === "project" && entry.grant.project_id === projectId;
  const entries = new Map((metadata?.secrets || []).filter(matches).map(entry => [entry.secret_id, entry]));
  return { entries, pending: metadata?.pendingRevocations || {}, supported, audit, auditId, auditName: entries.get(auditId)?.name, error };
}

export function mountTaskSecrets(host, { deviceId, projectId, callRpc, onChange }) {
  const accountId = authenticatedAccountId(), epoch = App.accountEpoch;
  if (!accountId) return { model: () => empty, dispose() {} };
  const context = contextFor(deviceId) || knownDeviceContext(deviceId);
  const cache = context.secretMetadataCache;
  const scope = { projectId, accountId, taskAttachments: true };
  const address = secretMetadataAddress(deviceId, scope);
  // The task record already holds frozen names before inventory and actions load.
  let model = pageModel(projectId, null, false);
  let disposed = false, auditId = null, auditGeneration = 0;
  let error = null, serial = 0;
  const sameAccount = () => epoch === App.accountEpoch && accountId === authenticatedAccountId();
  const active = () => !disposed && sameAccount() && contextFor(deviceId) === context && context.active();
  const auditAddress = id => taskSecretAuditAddress(deviceId, scope, id);
  const auditRecord = id => id ? readCached(auditAddress(id)) : null;

  async function read() {
    const request = ++serial;
    const [metadata, support, audit] = await Promise.all([readCached(address), readSecretSupport(deviceId), auditRecord(auditId)]);
    if (disposed || request !== serial) return;
    model = active() ? pageModel(projectId, metadata?.value, support.taskAttachments, audit?.value, auditId, error) : empty;
    onChange();
  }

  function owner(current) {
    const greeting = captureDeviceGreeting(context, { allowLegacy: true });
    const replyCurrent = () => current() && greeting?.current() && taskSecretsAvailable(greeting.capabilities);
    const assertCurrent = () => {
      if (!replyCurrent()) {
        const message = greeting ? TASK_SECRET_UPDATE_REQUIRED : deviceOfflineMark;
        throw Object.assign(new Error(message), { code: "scope_ended" });
      }
    };
    return { assertCurrent, replyCurrent };
  }

  async function revoke(secretId) {
    const guard = owner(active);
    await revokeTaskSecret({ address, scope, secretId, call: callRpc, current: active, sameAccount, ...guard });
  }

  async function audit(secretId, after = null) {
    if (!model.entries.has(secretId)) return;
    auditId = secretId;
    const generation = ++auditGeneration;
    const current = () => active() && generation === auditGeneration;
    const guard = owner(current);
    await read();
    try {
      await loadTaskSecretAudit({ address: auditAddress(secretId), projectId, secretId, after,
        call: callRpc, assertCurrent: guard.assertCurrent, current: guard.replyCurrent });
    } catch (error) {
      if (current()) throw error;
    }
  }

  function closeAudit() {
    auditId = null;
    auditGeneration += 1;
  }

  const controls = {
    taskSecretRevoke: revoke,
    taskSecretAudit: audit,
    taskSecretAuditMore: () => audit(auditId, model.audit?.next),
    taskSecretAuditClose: closeAudit,
  };
  const selector = "[data-task-secret-revoke], [data-task-secret-audit], [data-task-secret-audit-more], [data-task-secret-audit-close]";
  async function click(event) {
    const button = event.target.closest?.(selector);
    if (!button || button.disabled || !active()) return;
    const name = Object.keys(controls).find(key => Object.hasOwn(button.dataset, key));
    if (!name) return;
    const id = button.dataset[name] || auditId;
    error = null;
    try { await controls[name](button.dataset[name]); }
    catch (failure) { if (active()) error = { id, message: messageOf(failure) }; }
    if (active()) await read();
  }

  const stopTrack = cache?.track(scope, { active });
  const stopMetadata = subscribeCache(address, read);
  const stopSupport = subscribeCache(secretSupportAddress(deviceId), read);
  const stopState = onDeviceStateChanged(() => { if (!active()) void read(); });
  host.addEventListener("click", click);
  void recoverTaskSecretRevocations(address, active).catch(() => {});
  void read();
  return {
    model: () => active() ? model : empty,
    dispose() {
      disposed = true;
      closeAudit();
      stopTrack?.(); stopMetadata(); stopSupport(); stopState();
      host.removeEventListener("click", click);
    },
  };
}
