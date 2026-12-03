// Secret values never enter this module. It owns only the bridge's explicit
// metadata DTO and writes every pull before a consumer paints it.
import { taskSecretSelector, taskSecretStageOf } from "./taskSecretStage.js";
import { readCached, subscribeCache } from "./localCache.js";
import { admitSecretRead, publishSecretGroups, mergeSecretWrite, createSecretExpiry } from "./secretMetadataRecords.js";
import { onSecretsChanged } from "./secretMetadataEvents.js";

const SECRET_METADATA_KIND = "secret-metadata";
const STATUSES = new Set(["staged", "available", "expired", "revoked", "unavailable"]);
const presentText = (value) => typeof value === "string" && value.length > 0 && value.length <= 256 && !value.includes("\0");
const nullableInteger = (value) => value === null || Number.isSafeInteger(value);
const positiveRevision = (value) => Number.isSafeInteger(value) && value >= 1;

function invalidMetadata() {
  throw Object.assign(new Error("Secret metadata is invalid"), { code: "invalid_secret_metadata" });
}

function stageMetadata(stage) {
  if (!stage || ![stage.owner_id, stage.conversation_id, stage.generation].every(presentText)) invalidMetadata();
  if (stage.draft_id !== null && !presentText(stage.draft_id)) invalidMetadata();
  return Object.freeze({
    owner_id: stage.owner_id,
    conversation_id: stage.conversation_id,
    generation: stage.generation,
    draft_id: stage.draft_id,
  });
}

function grantMetadata(grant) {
  if (grant?.scope === "environment" && presentText(grant.environment_id)) {
    return Object.freeze({ scope: "environment", environment_id: grant.environment_id });
  }
  if (grant?.scope === "project" && presentText(grant.project_id)) {
    return Object.freeze({ scope: "project", project_id: grant.project_id });
  }
  if (grant?.scope === "agent" && [grant.agent_id, grant.conversation_id, grant.generation].every(presentText)) {
    return Object.freeze({
      scope: "agent",
      agent_id: grant.agent_id,
      conversation_id: grant.conversation_id,
      generation: grant.generation,
    });
  }
  invalidMetadata();
}

/** Copy the public DTO field by field. Unknown response fields cannot reach
 * IndexedDB, a draft, a diagnostic, or another tab. */
export function secretMetadataOf(value) {
  const source = Object(value);
  const valid = [
    value,
    [source.secret_id, source.request_id, source.name].every(presentText),
    [source.ttl_seconds, source.created_at, source.attached_at, source.expires_at, source.revoked_at].every(nullableInteger),
    positiveRevision(source.revision),
    STATUSES.has(source.status),
  ].every(Boolean);
  if (!valid) invalidMetadata();
  const grant = grantMetadata(source.grant);
  const scope = source.scope?.kind === "task" ? taskSecretStageOf(source.scope) : stageMetadata(source.scope);
  if (!scope || (scope.kind === "task" && (grant.scope !== "project" || grant.project_id !== scope.project_id))) invalidMetadata();
  return Object.freeze({
    secret_id: source.secret_id,
    request_id: source.request_id,
    name: source.name,
    ttl_seconds: source.ttl_seconds,
    grant,
    scope,
    created_at: source.created_at,
    attached_at: source.attached_at,
    expires_at: source.expires_at,
    revoked_at: source.revoked_at,
    revision: source.revision,
    status: source.status,
  });
}

export const secretFeaturesAvailable = (features) => features?.attachments === true
  && features.sealedUpload === true && features.metadataEvents === true;

function taskProjectScope({ projectId, accountId }) {
  if (![projectId, accountId].every(presentText)) throw new Error("Task secret metadata requires a project and account");
  return Object.freeze({ projectId, accountId, taskAttachments: true });
}

function normalizedScope(scope) {
  return scope?.taskAttachments === true ? taskProjectScope(scope) : threadMetadataScope(scope);
}

function threadMetadataScope(scope) {
  if (presentText(scope?.environmentId) && !scope.projectId) return Object.freeze({ environmentId: scope.environmentId });
  if (!presentText(scope?.projectId)) throw new Error("Secret metadata requires a project");
  const project = { projectId: scope.projectId, ...(presentText(scope.environmentId) ? { environmentId: scope.environmentId } : {}) };
  if (!scope.conversationId) return Object.freeze(project);
  if (![scope.ownerId, scope.agentId, scope.conversationId, scope.generation].every(presentText)) {
    throw new Error("Secret metadata requires an exact recipient generation");
  }
  return Object.freeze({
    ...project,
    ownerId: scope.ownerId,
    agentId: scope.agentId,
    conversationId: scope.conversationId,
    generation: scope.generation,
    draftId: scope.draftId ?? null,
  });
}

const scopeKey = (scope) => JSON.stringify(normalizedScope(scope));

export function secretMetadataAddress(deviceId, rawScope) {
  const scope = normalizedScope(rawScope);
  if (!scope.projectId) return { deviceId, entityId: scope.environmentId, kind: SECRET_METADATA_KIND, sub: "environment" };
  if (scope.taskAttachments) {
    return { deviceId, entityId: scope.projectId, kind: SECRET_METADATA_KIND, sub: JSON.stringify(["task", scope.accountId]) };
  }
  return scope.conversationId
    ? { deviceId, entityId: scope.conversationId, kind: SECRET_METADATA_KIND, sub: `${scope.ownerId}:${scope.agentId}:${scope.generation}` }
    : { deviceId, entityId: scope.projectId, kind: SECRET_METADATA_KIND, sub: "project" };
}

const projectScope = (projectId) => ({ projectId });
const stageOf = (scope) => scope.conversationId ? {
  owner_id: scope.ownerId,
  conversation_id: scope.conversationId,
  generation: scope.generation,
  draft_id: scope.draftId,
} : undefined;

function wireScope(rawScope) {
  const scope = normalizedScope(rawScope);
  if (scope.taskAttachments) return taskSecretSelector(scope.projectId);
  if (!scope.projectId) return { environment_id: scope.environmentId };
  return {
    project_id: scope.projectId,
    ...(scope.conversationId ? { stage: stageOf(scope) } : {}),
  };
}

function entryScope(metadata, queryScope) {
  if (metadata.scope.kind === "task") return taskProjectScope({ ...queryScope, projectId: metadata.grant.project_id });
  if (metadata.grant.scope === "environment") return { environmentId: metadata.grant.environment_id };
  if (metadata.grant.scope === "project") return projectScope(metadata.grant.project_id);
  const stage = metadata.scope;
  return {
    projectId: queryScope.projectId,
    ownerId: stage.owner_id,
    agentId: metadata.grant.agent_id,
    conversationId: stage.conversation_id,
    generation: stage.generation,
    draftId: stage.draft_id,
  };
}

function belongsTo(metadata, scope) {
  if (scope.taskAttachments) return metadata.scope.kind === "task" && metadata.scope.project_id === scope.projectId;
  return metadata.scope.kind !== "task" && belongsToThreadScope(metadata, scope);
}

function belongsToThreadScope(metadata, scope) {
  if (metadata.grant.scope === "environment") return metadata.grant.environment_id === scope.environmentId;
  if (metadata.grant.scope === "project") return metadata.grant.project_id === scope.projectId;
  return Boolean(scope.conversationId)
    && metadata.grant.agent_id === scope.agentId
    && metadata.grant.conversation_id === scope.conversationId
    && metadata.grant.generation === scope.generation
    && metadata.scope.owner_id === scope.ownerId
    && metadata.scope.conversation_id === scope.conversationId
    && metadata.scope.generation === scope.generation
    && metadata.scope.draft_id === scope.draftId;
}

function hintMatches(hint, scope) {
  switch (hint.scope) {
    case "device": return true;
    case "environment": return scope.environmentId === hint.environment_id;
    case "project": return scope.projectId === hint.project_id && !scope.conversationId;
    case "agent": return scope.ownerId === hint.entity_id && scope.conversationId === hint.conversation_id && scope.generation === hint.generation;
    default: return false;
  }
}

const trackedActive = (entry) => [...entry.registrations].some((registration) => registration.active());

function targetScopes(scope) {
  if (scope.taskAttachments || !scope.projectId) return [scope];
  const scopes = [projectScope(scope.projectId)];
  if (scope.conversationId) scopes.push(scope);
  if (scope.environmentId) scopes.push({ environmentId: scope.environmentId });
  return scopes;
}

function groupsFor(deviceId, scope, entries) {
  return targetScopes(scope).map(target => ({
    address: secretMetadataAddress(deviceId, target),
    primary: JSON.stringify(secretMetadataAddress(deviceId, target)) === JSON.stringify(secretMetadataAddress(deviceId, scope)),
    entries: entries.filter(entry => JSON.stringify(secretMetadataAddress(deviceId, entryScope(entry, scope))) === JSON.stringify(secretMetadataAddress(deviceId, target))),
  }));
}

export async function readCachedSecrets(deviceId, scope) {
  const record = await readCached(secretMetadataAddress(deviceId, scope));
  return (record?.value?.secrets || []).map((entry) => secretMetadataOf(entry));
}

function safeReadError(code = "metadata_unavailable") {
  return Object.assign(new Error("Secret metadata is unavailable"), { name: "SecretMetadataError", code });
}

/** A per-device cache coordinator. `track` names scopes views can paint; a
 * reconnect calls `refreshTracked`, and invalidation pushes only schedule the
 * same authoritative list read. */
export function createSecretMetadataCache({
  deviceId, call, capabilities, active = () => true, taskAccountId, taskActive = () => true, taskGreeting = () => null,
}) {
  if (!presentText(deviceId) || typeof call !== "function" || typeof capabilities !== "function") {
    throw new Error("Secret metadata cache requires a device, call, and capabilities");
  }
  const tracked = new Map();
  let disposed = false;
  const current = () => !disposed && active();
  const supported = () => current() && secretFeaturesAvailable(capabilities());
  const ownsScope = scope => current() && (!scope.taskAttachments || (scope.accountId === taskAccountId && taskActive()));
  const scopeSupported = scope => !scope.environmentId || capabilities()?.environmentScope === true;
  const expiry = createSecretExpiry(current);
  const watchGroups = groups => Promise.all(groups.map(group => expiry.watch(group.address)));

  async function upsert(raw, queryScope, { current: callerCurrent = () => true } = {}) {
    const metadata = secretMetadataOf(raw);
    const normalized = normalizedScope(queryScope || entryScope(metadata, queryScope || {}));
    if (!belongsTo(metadata, normalized)) invalidMetadata();
    const target = normalizedScope(entryScope(metadata, normalized));
    const stillOwns = () => ownsScope(target) && callerCurrent();
    if (!stillOwns()) return null;
    const address = secretMetadataAddress(deviceId, target);
    const committed = await mergeSecretWrite(address, [metadata], stillOwns);
    if (!committed && stillOwns()) throw safeReadError();
    await expiry.watch(address);
    return stillOwns() ? metadata : null;
  }

  function entriesOfPage(scope, page) {
    if (!page || !Array.isArray(page.secrets) || !Number.isSafeInteger(page.server_now)) throw safeReadError("invalid_metadata_page");
    // Parse the entire page before filtering scope transitions. A malformed
    // descriptor makes the snapshot incomplete and must not remove cached rows.
    const entries = page.secrets.map(secretMetadataOf);
    const matched = entries.filter(metadata => belongsTo(metadata, scope));
    if (scope.taskAttachments && matched.length !== entries.length) throw safeReadError("invalid_metadata_page");
    return matched;
  }

  async function readPage(scope, secretIds, requestIds, after, stillOwns) {
    const assertCurrent = () => { if (!stillOwns()) throw safeReadError(); };
    try {
      return await call("secrets.list", {
        scope: wireScope(scope),
        ...(scope.projectId && scope.environmentId && capabilities()?.environmentScope === true ? { include_environment: true } : {}),
        secret_ids: [...secretIds], request_ids: [...requestIds], after, limit: 100,
      }, ...(scope.taskAttachments ? [{ assertCurrent }] : []));
    } catch {
      throw safeReadError();
    }
  }

  const validCursor = (value) => value === null || presentText(value);
  const refreshCurrent = (scope) => {
    const trackedScope = tracked.get(scopeKey(scope));
    return current() && (!trackedScope || trackedActive(trackedScope));
  };
  function refreshOwner(scope) {
    if (!scope.taskAttachments) return () => refreshCurrent(scope);
    const greeting = taskGreeting();
    const key = scopeKey(scope);
    const registration = tracked.get(key);
    return () => ownsScope(scope) && greeting?.current() === true
      && tracked.get(key) === registration && (!registration || trackedActive(registration));
  }

  const nextCursor = (page) => page.next === undefined ? null : page.next;

  async function refresh(rawScope, { secretIds = [], requestIds = [] } = {}) {
    if (!supported()) return [];
    const scope = normalizedScope(rawScope);
    const stillOwns = refreshOwner(scope);
    if (!scopeSupported(scope) || !stillOwns()) return [];
    const addresses = targetScopes(scope).map(target => secretMetadataAddress(deviceId, target));
    const token = await admitSecretRead(addresses, stillOwns, secretMetadataAddress(deviceId, scope));
    if (!stillOwns()) return [];
    const page = await collectPages(scope, secretIds, requestIds, stillOwns);
    if (!stillOwns()) return [];
    const groups = groupsFor(deviceId, scope, page.entries);
    await publishSecretGroups(groups, { token, serverNow: page.serverNow, replace: !secretIds.length && !requestIds.length, selection: { secretIds, requestIds }, observe: expiry.now, active: stillOwns });
    await watchGroups(groups);
    return page.entries;
  }

  async function collectPages(scope, secretIds, requestIds, stillOwns) {
    const entries = [];
    let after = null, serverNow = 0;
    do {
      const page = await readPage(scope, secretIds, requestIds, after, stillOwns);
      if (!stillOwns()) return { entries: [], serverNow };
      entries.push(...entriesOfPage(scope, page));
      serverNow = Math.max(serverNow, page.server_now);
      after = nextCursor(page);
      if (!validCursor(after)) throw safeReadError("invalid_metadata_page");
    } while (after !== null);
    return { entries, serverNow };
  }

  function track(rawScope, { active: scopeActive = () => true } = {}) {
    const scope = normalizedScope(rawScope);
    if (!ownsScope(scope)) return () => {};
    void Promise.all(targetScopes(scope).map(target => expiry.watch(secretMetadataAddress(deviceId, target)))).catch(() => {});
    const key = scopeKey(scope);
    const entry = tracked.get(key) || { scope, registrations: new Set() };
    const wasActive = trackedActive(entry);
    const registration = { active: scopeActive };
    entry.registrations.add(registration);
    tracked.set(key, entry);
    if (!wasActive && trackedActive(entry)) void refresh(scope).catch(() => {});
    return () => {
      entry.registrations.delete(registration);
      if (!entry.registrations.size && tracked.get(key) === entry) tracked.delete(key);
    };
  }

  async function refreshTracked() {
    if (!supported()) return [];
    return Promise.all([...tracked.values()].filter(trackedActive).map((entry) => refresh(entry.scope)));
  }

  function onHint(hint) {
    if (!supported()) return;
    const candidates = [...tracked.values()].filter(entry => trackedActive(entry) && hintMatches(hint, entry.scope));
    for (const entry of candidates) {
      const filters = hint.truncated || entry.scope.taskAttachments ? {} : { secretIds: hint.secret_ids };
      void refresh(entry.scope, filters).catch(() => {});
    }
  }

  const stopEvents = onSecretsChanged(deviceId, onHint);
  return Object.freeze({
    refresh,
    refreshTracked,
    track,
    upsert,
    async read(rawScope) {
      const scope = normalizedScope(rawScope);
      if (!ownsScope(scope)) return [];
      await expiry.watch(secretMetadataAddress(deviceId, scope));
      const entries = await readCachedSecrets(deviceId, scope);
      return ownsScope(scope) ? entries : [];
    },
    async findRequest(rawScope, requestId) {
      const scope = normalizedScope(rawScope);
      if (!ownsScope(scope) || scope.taskAttachments) return null;
      const scopes = [scope];
      if (scope.conversationId) scopes.push(projectScope(scope.projectId));
      if (scope.projectId && scope.environmentId) scopes.push({ environmentId: scope.environmentId });
      const lists = await Promise.all(scopes.map((candidate) => readCachedSecrets(deviceId, candidate)));
      return lists.flat().find((entry) => entry.request_id === requestId) || null;
    },
    subscribe(rawScope, listener) {
      const scope = normalizedScope(rawScope);
      const address = secretMetadataAddress(deviceId, scope);
      return subscribeCache(address, () => {
        if (!ownsScope(scope)) return;
        void readCachedSecrets(deviceId, scope).then(entries => { if (ownsScope(scope)) listener(entries); });
      });
    },
    dispose() {
      disposed = true;
      tracked.clear();
      stopEvents();
      expiry.dispose();
    },
  });
}
