import { App } from "../../appState.js";
import { authenticatedAccountId } from "../accountIdentity.js";
import { uiAddress, updateUiState } from "../localUiState.js";
import { readUiRecord, subscribeUiRecords } from "../localUiStore.js";
import { isVoiceModelName } from "./descriptor.js";
import { validVoicePermissions, VOICE_PERMISSION_ROWS } from "./permissionRows.js";

const VERSION = 1;
const initialPermissions = Object.fromEntries(VOICE_PERMISSION_ROWS.map(({ key, initial }) => [key, initial]));
const disabling = new Map();
const disableListeners = new Set();

export const voiceSettingsAddress = (accountId) =>
  uiAddress({ view: "account", entityId: accountId, kind: "voice-agent" });

export function captureVoiceSettingsAccount() {
  const id = authenticatedAccountId();
  if (!id) return null;
  const epoch = App.accountEpoch;
  return { id, current: () => App.accountEpoch === epoch && authenticatedAccountId() === id };
}

function providerChoice(provider) {
  const { deviceId, model } = provider ?? {};
  if (typeof deviceId !== "string" || !deviceId || deviceId.length > 128 || !isVoiceModelName(model)) return null;
  return { deviceId, model };
}

const savedRevision = (value) => Number.isSafeInteger(value) && value > 0 ? value : 0;

function settingsFrom(value) {
  const saved = value?.version === VERSION ? value : {};
  return {
    version: VERSION,
    revision: savedRevision(saved.revision),
    enabled: saved.enabled === true,
    provider: providerChoice(saved.provider),
    shareAcrossDevices: saved.shareAcrossDevices === true,
    announcements: { enabled: saved.announcements?.enabled === true },
    permissions: validVoicePermissions(saved.permissions),
  };
}

export async function readVoiceSettings(account) {
  if (!account?.current()) return null;
  const record = await readUiRecord(voiceSettingsAddress(account.id), { strict: true });
  if (!account.current()) return null;
  const settings = settingsFrom(record?.value);
  return disabling.has(account.id) ? { ...settings, enabled: false } : settings;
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
  const disablingHere = (id, finished) => {
    if (id !== account.id || !account.current()) return;
    if (finished) { void refresh(); return; }
    generation += 1;
    listener(last ? { ...last, enabled: false } : null);
  };
  const unsubscribe = subscribeUiRecords(voiceSettingsAddress(account.id), refresh);
  disableListeners.add(disablingHere);
  void refresh();
  return () => { generation += 1; unsubscribe(); disableListeners.delete(disablingHere); };
}

function beginDisable(accountId) {
  disabling.set(accountId, (disabling.get(accountId) ?? 0) + 1);
  for (const listener of disableListeners) listener(accountId);
  return () => {
    const remaining = disabling.get(accountId) - 1;
    if (remaining) {
      disabling.set(accountId, remaining);
      return;
    }
    disabling.delete(accountId);
    for (const listener of disableListeners) listener(accountId, true);
  };
}

export async function saveVoiceSettings(account, edit, { useInitialPermissions = false } = {}) {
  if (!account?.current()) return false;
  const finishDisable = edit.enabled === false ? beginDisable(account.id) : null;
  try {
    return await updateUiState(voiceSettingsAddress(account.id), (value) => {
      const held = settingsFrom(value);
      const defaults = useInitialPermissions && !held.revision ? initialPermissions : {};
      return settingsFrom({ ...held, ...edit, version: VERSION, revision: held.revision + 1,
        permissions: { ...defaults, ...held.permissions, ...validVoicePermissions(edit.permissions) } });
    }, account.current);
  } finally {
    finishDisable?.();
  }
}
