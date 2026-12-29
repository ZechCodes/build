import { uiAddress } from "../localUiState.js";
import { readUiValues, subscribeUiRecords, updateUiRecords } from "../localUiStore.js";
import { editVoiceRecord, legacySettings, migrateLegacyPolicy, providerChoice, serviceSettings } from "./serviceSettings.js";
import { sameVoiceProvider } from "./serviceIdentity.js";

const pending = new Map();
const pendingListeners = new Set();
let startEditGeneration = 0;

export const voiceSettingsAddress = (accountId) =>
  uiAddress({ view: "account", entityId: accountId, kind: "voice-agent" });

export const voiceServiceSettingsAddress = (accountId) =>
  uiAddress({ view: "account", entityId: accountId, kind: "voice-agent-services" });

const settingsAddresses = (id) => [voiceSettingsAddress(id), voiceServiceSettingsAddress(id)];

export async function readVoiceSettings(account) {
  if (!account?.current()) return null;
  const [old, saved] = await readUiValues(settingsAddresses(account.id));
  if (!account.current()) return null;
  const settings = saved === undefined ? legacySettings(old) : serviceSettings(saved);
  return withPending(account.id, settings);
}

export function watchVoiceSettings(account, listener) {
  if (!account?.current()) { listener(null); return () => {}; }
  let generation = 0;
  let last = null;
  const refresh = async () => {
    const wanted = ++generation;
    const value = await readVoiceSettings(account).catch(() => null);
    if (wanted === generation) { last = value; listener(last); }
  };
  const pendingHere = (id, finished) => {
    if (id !== account.id || !account.current()) return;
    if (finished) { void refresh(); return; }
    generation += 1;
    listener(last && withPending(id, last));
  };
  const subscriptions = settingsAddresses(account.id).map((address) => subscribeUiRecords(address, refresh));
  pendingListeners.add(pendingHere);
  void refresh();
  return () => { generation += 1; subscriptions.forEach((stop) => stop()); pendingListeners.delete(pendingHere); };
}

function withPending(id, settings) {
  const edits = [...(pending.get(id) ?? [])];
  const revoking = edits.some(({ revoke }) => revoke && sameVoiceProvider(revoke, settings.provider));
  return { ...settings, enabled: settings.enabled && !edits.some(({ stopsVoice }) => stopsVoice),
    ...(revoking && { debugGrant: null }), policyPending: edits.some(({ affectsPolicy }) => affectsPolicy) };
}

function beginEdit(id, edit) {
  const holds = pending.get(id) ?? new Set();
  const settled = Promise.withResolvers();
  const stopsVoice = edit.enabled === false || Object.hasOwn(edit, "provider");
  const affectsPolicy = stopsVoice || Boolean(edit.permissions || edit.copyFrom) || Object.hasOwn(edit, "shareAcrossDevices");
  const affectsStart = affectsPolicy || typeof edit.localDebug === "boolean";
  const token = { stopsVoice, affectsPolicy, affectsStart, settled: settled.promise,
    revoke: edit.localDebug === false && edit.target };
  if (affectsStart) startEditGeneration += 1;
  holds.add(token);
  pending.set(id, holds);
  for (const listener of pendingListeners) listener(id, false);
  return () => {
    if (affectsStart) startEditGeneration += 1;
    holds.delete(token);
    settled.resolve();
    if (!holds.size) pending.delete(id);
    for (const listener of pendingListeners) listener(id, true);
  };
}

/** Start must see the committed permission choices if an edit is already underway. */
export async function readVoiceStartSettings(account) {
  for (;;) {
    const generation = startEditGeneration;
    const settings = await readVoiceSettings(account);
    if (!settings) return null;
    const edits = [...(pending.get(account.id) ?? [])].filter(({ affectsStart }) => affectsStart);
    if (!edits.length && generation === startEditGeneration) return settings;
    await Promise.all(edits.map(({ settled }) => settled));
  }
}

export async function saveVoiceSettings(account, edit, { useInitialPermissions = false } = {}) {
  if (!account?.current()) return false;
  const finishEdit = beginEdit(account.id, edit);
  try {
    return await updateUiRecords(settingsAddresses(account.id), (values) =>
      editVoiceRecord(values, edit, useInitialPermissions), account.current);
  } finally {
    finishEdit();
  }
}

export async function migrateVoiceService(account, provider, current = account.current) {
  const selected = providerChoice(provider);
  if (!current() || !account.current() || selected?.serviceId !== "legacy") return false;
  return updateUiRecords(settingsAddresses(account.id), ([old, saved]) => {
    const held = saved ? serviceSettings(saved) : legacySettings(old);
    const migrated = migrateLegacyPolicy(held, selected, saved?.policies);
    return migrated ? [undefined, migrated] : null;
  }, () => current() && account.current());
}
