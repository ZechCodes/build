// Cached webhook settings: whether a device's bridge speaks webhooks.v1, each
// scope's hook inventory and each hook's recent calls. The panels paint only
// from these records. A rotation reply writes only the newer credential's
// metadata onto its hook row; the credential value is never written here.
import { callOf, credentialOf, hookOf } from "./webhookModel.js";
import { mergeCachedAtomically, readCached, subscribeCache } from "./localCache.js";

export const webhookSupportAddress = deviceId => ({ deviceId, entityId: "", kind: "webhook-support", sub: "" });
export const webhookInventoryAddress = (deviceId, projectId) =>
  ({ deviceId, entityId: projectId || "", kind: "webhook-inventory", sub: "" });
export const webhookCallsAddress = (deviceId, hookId) => ({ deviceId, entityId: "", kind: "webhook-calls", sub: hookId });

/** The latest accepted greeting's word, kept for painting while offline.
 *  Dispatch still checks the live greeting. */
export function rememberWebhookSupport(deviceId, capabilities, current = () => true) {
  if (!deviceId) return Promise.resolve(false);
  const supported = capabilities?.webhooks?.v1 === true;
  return mergeCachedAtomically(webhookSupportAddress(deviceId), () => current() ? { supported } : null);
}

export async function readWebhookSupport(deviceId) {
  return (await readCached(webhookSupportAddress(deviceId)))?.value?.supported === true;
}

const valueAt = async address => (await readCached(address))?.value ?? null;
export const readInventory = (deviceId, projectId) => valueAt(webhookInventoryAddress(deviceId, projectId));
export const readCalls = (deviceId, hookId) => valueAt(webhookCallsAddress(deviceId, hookId));

/** A first page (`cursor` null) replaces what the scope held. A later page
 *  joins only the list whose next cursor it was asked with, so a page that
 *  arrives after a refresh never lands on the newer list. */
function writePage(address, field, of, page, cursor) {
  const rows = page[field].map(of).filter(Boolean);
  return mergeCachedAtomically(address, held => {
    const fresh = { ...page, [field]: rows };
    if (cursor === null) return fresh;
    if (!held || held.nextCursor !== cursor) return null;
    const key = field === "hooks" ? "hook_id" : "delivery_id";
    const seen = new Set(held[field].map(row => row[key]));
    return { ...fresh, [field]: [...held[field], ...rows.filter(row => !seen.has(row[key]))] };
  });
}

export const writeInventoryPage = (deviceId, projectId, page, { cursor }) =>
  writePage(webhookInventoryAddress(deviceId, projectId), "hooks", hookOf, page, cursor);

export const writeCallsPage = (deviceId, hookId, page, { cursor }) =>
  writePage(webhookCallsAddress(deviceId, hookId), "calls", callOf, page, cursor);

/** Put a newer credential's metadata (never a value) on one cached hook row.
 *  A credential older than the row's is ignored. */
export function writeHookCredential(deviceId, projectId, hookId, credential) {
  const fresh = credentialOf(credential);
  return mergeCachedAtomically(webhookInventoryAddress(deviceId, projectId), held => {
    const hook = held?.hooks?.find(row => row.hook_id === hookId);
    if (!hook || fresh.key_version < hook.credential.key_version) return null;
    return { ...held, hooks: held.hooks.map(row => row === hook ? { ...row, credential: fresh } : row) };
  });
}

/** Hear writes to one address; answers the way to stop. */
export const watchWebhookRecord = (address, listener) => subscribeCache(address, listener);
