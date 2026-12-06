import { cachedAddresses, DELETE_CACHED_RECORD, mergeCachedRecordsTogether, readCached } from "./localCache.js";
import { randomToken } from "./idbRecords.js";
import {
  newerSecretEntry, nextSecretObservation, secretOrderAddress, secretReadAdmitted, terminalSecretEntry,
} from "./secretMetadataRecords.js";
import { belongsToInventory, inventoryScopeOf } from "./secretInventoryMetadata.js";

// The board evicts unnamed entity records. Management data instead belongs
// to the device namespace, with the authenticated account in every subkey.
const inventoryPrefix = ({ deviceId }) => ({ deviceId, entityId: "", kind: "secret-inventory" });

export const inventoryAddress = (namespace, kind, key = null) =>
  ({ ...inventoryPrefix(namespace), kind, sub: JSON.stringify([namespace.accountId, key]) });

export const managementInventoryAddress = (deviceId, accountId, scope) =>
  inventoryAddress({ deviceId, accountId }, "secret-inventory", inventoryScopeOf(scope));

const controlAddress = namespace => inventoryAddress(namespace, "secret-inventory-control");
const revisionAddress = (namespace, id) => inventoryAddress(namespace, "secret-inventory-revision", id);
const mutationAddress = (namespace, key) => inventoryAddress(namespace, "secret-inventory-mutation", key);
const projectMutation = id => JSON.stringify(["project", id]);
const environmentMutation = id => JSON.stringify(["environment", id]);
const sourceMutation = source => source.project_id
  ? projectMutation(source.project_id) : environmentMutation(source.environment_id);

function scopeMutations(namespace, scope) {
  const mutations = [sourceMutation(scope)];
  if (scope.include_environment) mutations.push(environmentMutation(scope.environmentId));
  return mutations.map(sub => mutationAddress(namespace, sub));
}

const byId = (left, right) => left.secret_id.localeCompare(right.secret_id);

const olderThan = (row, held) => Boolean(held && (held.revision > row.revision
  || held.revision === row.revision && terminalSecretEntry(held) && !terminalSecretEntry(row)));

export const inventoryDeadline = row => terminalSecretEntry(row) ? null : row.expires_at;
const elapsed = (row, time) => inventoryDeadline(row) !== null && row.expires_at <= time;

function rowsAtTime(rows, coverage, time) {
  if (coverage.mode === "agent") return rows.filter(row => !elapsed(row, time));
  return rows.map(row => elapsed(row, time) ? { ...row, status: "expired" } : row);
}

export function expireInventory(record, time) {
  const secrets = rowsAtTime(record.secrets, record.coverage, time);
  if (secrets.length === record.secrets.length && secrets.every((row, index) => row === record.secrets[index])) return null;
  return { ...record, secrets, clock_now: time, observed_at_ms: Date.now() };
}

export async function admitInventoryRead(namespace, address, scope, active) {
  const token = randomToken();
  const mutations = scopeMutations(namespace, scope);
  let stamps;
  const committed = await mergeCachedRecordsTogether([secretOrderAddress(address), ...mutations], ([, ...fences]) => {
    if (!active()) return null;
    stamps = fences.map(record => record?.value?.token);
    return [{ token }];
  }, { notify: false });
  return committed ? { token, mutations, stamps } : null;
}

function snapshotOf(held, snapshot, observe) {
  const observation = nextSecretObservation(held, snapshot.serverNow, held && observe(held));
  if (!observation) return null;
  const previous = new Map(held?.secrets.map(row => [row.secret_id, row]));
  const rows = snapshot.secrets.map(row => newerSecretEntry(previous.get(row.secret_id), row));
  const secrets = rowsAtTime(rows, snapshot.coverage, observation.clock_now);
  return { ...observation, coverage: snapshot.coverage, secrets };
}

function publicationIsCurrent(order, fences, admission, active) {
  return active() && secretReadAdmitted(order, admission.token)
    && fences.every((record, index) => record?.value?.token === admission.stamps[index]);
}

export function publishInventory(namespace, address, admission, snapshot, active, observe) {
  const revisions = snapshot.secrets.map(row => revisionAddress(namespace, row.secret_id));
  const addresses = [controlAddress(namespace), secretOrderAddress(address), address, ...admission.mutations, ...revisions];
  return mergeCachedRecordsTogether(addresses, ([control, order, held, ...guards]) => {
    const fences = guards.slice(0, admission.mutations.length);
    if (!publicationIsCurrent(order, fences, admission, active)) return null;
    const markers = guards.slice(admission.mutations.length);
    if (snapshot.secrets.some((row, index) => olderThan(row, markers[index]?.value))) return null;
    const next = snapshotOf(held?.value, snapshot, observe);
    if (!next) return null;
    return [held ? null : { scopes: randomToken() }, { token: randomToken() }, next];
  });
}

export function invalidateInventory(address, active) {
  return mergeCachedRecordsTogether([secretOrderAddress(address), address], () =>
    active() ? [{ token: randomToken() }, DELETE_CACHED_RECORD] : null);
}

function withAcknowledgment(rows, entry, scope) {
  const previous = rows.get(entry.secret_id);
  if (newerSecretEntry(previous, entry) !== entry) return;
  if (!belongsToInventory(entry, scope) || scope.mode === "agent" && entry.status !== "available") {
    rows.delete(entry.secret_id);
    return;
  }
  // A shared row may be shadowed for this agent. Its absence can be resolved
  // only by an effective read. An exact available Agent grant is independent.
  if (scope.mode !== "agent" || previous || entry.grant === "agent") rows.set(entry.secret_id, entry);
}

function removeShadowedEnvironment(rows, scope, entries) {
  if (!scope.include_environment) return;
  const overrides = new Set(entries.filter(row => row.grant === "project" && row.status === "available"
    && row.source.project_id === scope.project_id).map(row => row.name));
  for (const [id, row] of rows) {
    if (row.grant === "environment" && overrides.has(row.name)) rows.delete(id);
  }
}

function patchRows(record, scope, entries, observe) {
  if (!record) return null;
  const rows = new Map(record.secrets.map(row => [row.secret_id, row]));
  entries.forEach(entry => withAcknowledgment(rows, entry, scope));
  removeShadowedEnvironment(rows, scope, entries);
  if (rows.size === record.secrets.length && record.secrets.every(row => rows.get(row.secret_id) === row)) return null;
  const secrets = rowsAtTime([...rows.values()].sort(byId), scope, observe(record));
  return { ...record, secrets };
}

function eligibleAcks(entries, markers, records) {
  const newest = new Map(entries.map((row, index) => [row.secret_id, markers[index]?.value]));
  for (const record of records) {
    for (const row of record?.value.secrets || []) {
      if (newest.has(row.secret_id)) newest.set(row.secret_id, newerSecretEntry(newest.get(row.secret_id), row));
    }
  }
  return entries.map((row, index) => {
    const marker = markers[index]?.value;
    if (marker?.revision === row.revision && marker.status === row.status) return null;
    return olderThan(row, newest.get(row.secret_id)) ? null : row;
  });
}

function applyAcks(entries, markers, mutations, heldScopes, scopes, observe) {
  const changes = eligibleAcks(entries, markers, heldScopes);
  const accepted = changes.filter(Boolean);
  if (!accepted.length) return null;
  const affected = new Set(accepted.map(row => sourceMutation(row.source)));
  const fences = mutations.map(sub => affected.has(sub) ? { token: randomToken() } : null);
  const patches = heldScopes.map((held, index) =>
    patchRows(held?.value, scopes[index], accepted, record => observe(index, record)));
  return [null, ...changes.map(row => row && { revision: row.revision, status: row.status }), ...fences, ...patches];
}

// An acknowledgment updates every held coverage, including another tab's.
// A first publication between enumeration and the transaction changes the
// scope token. Re-enumerate before applying so that coverage is included too.
export async function acknowledgeInventory(namespace, entries, active, observe) {
  const control = controlAddress(namespace);
  const revisions = entries.map(row => revisionAddress(namespace, row.secret_id));
  const mutations = [...new Set(entries.map(row => sourceMutation(row.source)))];
  const fences = mutations.map(sub => mutationAddress(namespace, sub));
  while (active()) {
    const scopeToken = (await readCached(control))?.value?.scopes;
    const addresses = (await cachedAddresses(inventoryPrefix(namespace)))
      .filter(address => JSON.parse(address.sub)[0] === namespace.accountId);
    const scopes = addresses.map(address => JSON.parse(address.sub)[1]);
    let retry = false;
    const committed = await mergeCachedRecordsTogether([control, ...revisions, ...fences, ...addresses], ([held, ...rest]) => {
      if (!active()) return null;
      retry = held?.value?.scopes !== scopeToken;
      if (retry) return null;
      return applyAcks(entries, rest.slice(0, revisions.length), mutations, rest.slice(revisions.length + fences.length), scopes,
        (index, record) => observe(addresses[index], record));
    });
    if (!retry) return committed ? addresses : null;
  }
  return null;
}
