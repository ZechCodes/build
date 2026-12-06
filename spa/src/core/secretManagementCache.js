import { mergeCachedAtomically, readCached, readCachedMany, subscribeCache } from "./localCache.js";
import { onSecretsChanged } from "./secretMetadataEvents.js";
import { createSecretExpiry, newerSecretEntry } from "./secretMetadataRecords.js";
import { INVENTORY_PAGE_SIZE, inventoryCoverageOf, inventoryPageOf, inventoryRowOf, inventoryScopeOf } from "./secretInventoryMetadata.js";
import {
  acknowledgeInventory, admitInventoryRead, expireInventory, inventoryAddress, inventoryDeadline,
  invalidateInventory, managementInventoryAddress, publishInventory,
} from "./secretInventoryRecords.js";
import { secretManagementSupport, supportsManagementCoverage } from "./secretManagementSupport.js";

export { managementInventoryAddress };

async function readPage(call, query, scope, coverage, owns, signal) {
  const assertCurrent = () => {
    if (!owns()) throw new Error("Secret inventory scope ended");
  };
  assertCurrent();
  const raw = await call("secrets.inventory", query, { assertCurrent, signal });
  assertCurrent();
  return inventoryPageOf(raw, scope, coverage);
}

function followsPage(page, previous, lastId = "") {
  if (previous && (page.basis !== previous.basis || page.serverNow < previous.serverNow)) return false;
  for (const row of page.secrets) {
    if (row.secret_id <= lastId) return false;
    lastId = row.secret_id;
  }
  return true;
}

async function collectInventory(call, scope, owns, signal, restart = true) {
  const coverage = inventoryCoverageOf(scope);
  const secrets = [];
  const cursors = new Set();
  let after = null;
  let previous = null;
  do {
    const query = { ...coverage, after, limit: INVENTORY_PAGE_SIZE };
    const page = await readPage(call, query, scope, coverage, owns, signal).catch(error => {
      if (query.after !== null && error.code === "invalid_params") return null;
      throw error;
    });
    if (!page) return restart && owns() ? collectInventory(call, scope, owns, signal, false) : null;
    if (!followsPage(page, previous, secrets.at(-1)?.secret_id) || cursors.has(page.next)) return null;
    previous = page;
    secrets.push(...page.secrets);
    after = page.next;
    cursors.add(after);
  } while (after !== null);
  return { coverage, secrets, serverNow: previous.serverNow };
}

const matchesHint = {
  device: () => true,
  project: (scope, hint) => scope.project_id === hint.project_id,
  environment: (scope, hint) => (scope.environment_id ?? scope.environmentId) === hint.environment_id,
  agent: (scope, hint) => scope.owner_id === hint.entity_id && scope.conversation_id === hint.conversation_id
    && scope.generation === hint.generation,
};
const trackingActive = entry => [...entry.registrations].some(registration => registration());
const renderedSnapshot = (record, scope) => Object.freeze({
  coverage: inventoryCoverageOf(scope), secrets: Object.freeze(record.secrets.map(inventoryRowOf)),
});

function sharesInventorySource(scope, { project_id, environment_id }) {
  return project_id ? scope.project_id === project_id : (scope.environment_id ?? scope.environmentId) === environment_id;
}

function supportsRows(support, rows) {
  return rows.every(row => supportsManagementCoverage(support, {
    mode: row.source.kind, include_task_attachments: row.source.kind === "task",
  }));
}

function entriesByRevision(raw) {
  const rows = new Map();
  for (const row of raw.map(inventoryRowOf)) rows.set(row.secret_id, newerSecretEntry(rows.get(row.secret_id), row));
  return [...rows.values()];
}

/** Per-device/account management cache. Tracks read authority separately from
 * cached support. The caller owns navigation and exact roster authority. */
export function createSecretManagementCache({
  deviceId, accountId, call, greeting, active = () => true, watchCoverage = () => () => {},
}) {
  const namespace = { deviceId, accountId };
  const supportAddress = inventoryAddress(namespace, "secret-management-support");
  const tracked = new Map();
  let disposed = false;
  const current = () => Boolean(accountId && deviceId) && !disposed && active();
  const addressOf = scope => managementInventoryAddress(deviceId, accountId, scope);
  const expiry = createSecretExpiry(current, {
    deadline: inventoryDeadline, expire: expireInventory, onExpire: address => {
      const entry = tracked.get(address.sub);
      if (entry) schedule(entry);
    },
  });

  function rememberGreeting(capabilities, stands) {
    const support = secretManagementSupport(capabilities);
    return mergeCachedAtomically(supportAddress, held =>
      current() && stands() && Object.keys(support).some(key => held?.[key] !== support[key]) ? support : null);
  }

  const publishedSupport = async () => {
    const record = current() && await readCached(supportAddress);
    return current() && record?.value ? Object.freeze(record.value) : null;
  };

  function ownsRead(address, scope, { signal, active: callerActive = () => true }) {
    const accepted = greeting();
    const supported = supportsManagementCoverage(secretManagementSupport(accepted?.capabilities), scope);
    const entry = tracked.get(address.sub);
    const generation = entry?.generation;
    const stillTracked = () => tracked.get(address.sub) === entry
      && (!entry || entry.generation === generation && trackingActive(entry));
    return () => current() && supported && accepted?.current() && !signal?.aborted && callerActive() && stillTracked();
  }

  async function refresh(rawScope, options = {}) {
    const scope = inventoryScopeOf(rawScope);
    const address = addressOf(scope);
    const owns = ownsRead(address, scope, options);
    if (!owns()) return false;
    try {
      const admission = await admitInventoryRead(namespace, address, scope, owns);
      if (!admission) return false;
      const snapshot = await collectInventory(call, scope, owns, options.signal);
      if (!snapshot) return false;
      const committed = await publishInventory(namespace, address, admission, snapshot, owns, record => expiry.now(address, record));
      if (committed && owns()) await expiry.watch(address);
      return committed;
    } catch {
      return false;
    }
  }

  function ownsView(address, callerActive) {
    const entry = tracked.get(address.sub);
    return () => current() && callerActive() && (!entry || tracked.get(address.sub) === entry && trackingActive(entry));
  }

  async function read(rawScope, { active: callerActive = () => true } = {}) {
    const scope = inventoryScopeOf(rawScope);
    const address = addressOf(scope);
    const owns = ownsView(address, callerActive);
    if (!supportsManagementCoverage(await publishedSupport(), scope) || !owns()) return null;
    await expiry.watch(address);
    const [support, record] = await readCachedMany([supportAddress, address]);
    return owns() && record?.value && supportsManagementCoverage(support?.value, scope)
      ? renderedSnapshot(record.value, scope) : null;
  }

  async function acknowledge(raw, { active: callerActive = () => true } = {}) {
    const accepted = greeting();
    const owns = () => current() && accepted?.current() && callerActive();
    if (!owns()) return false;
    const rows = entriesByRevision(raw);
    if (!rows.length || !supportsRows(secretManagementSupport(accepted.capabilities), rows)) return false;
    const addresses = await acknowledgeInventory(namespace, rows, owns, expiry.now);
    if (!addresses) return false;
    refreshAcknowledgedScopes(addresses, rows);
    return true;
  }

  function refreshAcknowledgedScopes(addresses, rows) {
    for (const address of addresses) {
      const entry = tracked.get(address.sub);
      if (!entry) continue;
      if (rows.some(row => sharesInventorySource(entry.scope, row.source))) schedule(entry);
      void expiry.watch(address).catch(() => {});
    }
  }

  function schedule(entry) {
    if (!current() || !trackingActive(entry)) return;
    entry.generation += 1;
    if (entry.queued || entry.running?.current()) return;
    entry.queued = true;
    queueMicrotask(() => {
      entry.queued = false;
      void refreshScheduled(entry).catch(() => {});
    });
  }

  async function refreshScheduled(entry) {
    const opening = greeting();
    if (!opening?.current() || !trackingActive(entry)) return;
    entry.running = opening;
    const generation = entry.generation;
    try {
      await refresh(entry.scope, { signal: entry.lifetime.signal });
    } finally {
      // A reconnect can refresh immediately while a superseded call settles.
      if (entry.running === opening) {
        entry.running = null;
        if (entry.generation !== generation) schedule(entry);
      }
    }
  }

  function track(rawScope, { active: scopeActive = () => true } = {}) {
    if (!current()) return () => {};
    const scope = inventoryScopeOf(rawScope);
    const address = addressOf(scope);
    const key = address.sub;
    const entry = tracked.get(key) || {
      scope, registrations: new Set(), generation: 0, lifetime: new AbortController(),
    };
    const registration = () => scopeActive();
    const wasActive = trackingActive(entry);
    entry.registrations.add(registration);
    tracked.set(key, entry);
    if (entry.registrations.size === 1) {
      entry.stopCoverage = watchCoverage(scope, () => schedule(entry), () => current() && trackingActive(entry));
    }
    if (!wasActive) {
      void expiry.watch(address).catch(() => {});
      schedule(entry);
    }
    return () => {
      entry.registrations.delete(registration);
      if (!entry.registrations.size && tracked.get(key) === entry) {
        tracked.delete(key);
        retireTracking(entry);
        expiry.unwatch(address);
      }
    };
  }

  // Consumers choosing between coverages can wake on changes before reading a snapshot.
  function watch(scope, listener) {
    const stops = [subscribeCache(addressOf(scope), listener), subscribeCache(supportAddress, listener)];
    return () => stops.forEach(stop => stop());
  }

  function subscribe(scope, listener, options) {
    let listening = true;
    const publish = () => void read(scope, options).then(snapshot => {
      if (listening && current()) listener(snapshot);
    }).catch(() => {});
    const stop = watch(scope, publish);
    return () => { listening = false; stop(); };
  }

  function retireTracking(entry) {
    entry.registrations.clear();
    entry.lifetime.abort();
    entry.stopCoverage();
  }

  function invalidate(scope) {
    const address = addressOf(scope);
    const entry = tracked.get(address.sub);
    if (entry) {
      tracked.delete(address.sub);
      retireTracking(entry);
    }
    expiry.unwatch(address);
    return invalidateInventory(address, current);
  }

  const stopEvents = onSecretsChanged(deviceId, hint => {
    for (const entry of tracked.values()) if (matchesHint[hint.scope](entry.scope, hint)) schedule(entry);
  });
  return Object.freeze({
    read, refresh, acknowledge, track, subscribe, watch, invalidate, rememberGreeting, readSupport: publishedSupport,
    refreshTracked() { for (const entry of tracked.values()) schedule(entry); },
    dispose() {
      disposed = true;
      for (const entry of tracked.values()) retireTracking(entry);
      tracked.clear();
      stopEvents();
      expiry.dispose();
    },
  });
}
