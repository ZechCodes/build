import { App } from "../../appState.js";
import { authenticatedAccountId } from "../accountIdentity.js";
import { uiAddress, updateUiState } from "../localUiState.js";
import { readUiRecord, subscribeUiRecords } from "../localUiStore.js";
import { isVoiceModelName } from "./descriptor.js";
import { validVoicePermissions, VOICE_PERMISSION_ROWS } from "./permissionRows.js";
import { spokenUpdateChoices, validSpokenUpdates } from "./updateRows.js";

const VERSION = 1;
const initialPermissions = Object.fromEntries(VOICE_PERMISSION_ROWS.map(({ key, initial }) => [key, initial]));
const pending = new Map();
const pendingListeners = new Set();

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
    announcements: spokenUpdateChoices(saved.announcements),
    permissions: validVoicePermissions(saved.permissions),
  };
}

export async function readVoiceSettings(account) {
  if (!account?.current()) return null;
  const record = await readUiRecord(voiceSettingsAddress(account.id), { strict: true });
  if (!account.current()) return null;
  const settings = settingsFrom(record?.value);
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
  const unsubscribe = subscribeUiRecords(voiceSettingsAddress(account.id), refresh);
  pendingListeners.add(pendingHere);
  void refresh();
  return () => { generation += 1; unsubscribe(); pendingListeners.delete(pendingHere); };
}

function withPending(id, settings) {
  const holds = pending.get(id);
  if (!holds?.size) return { ...settings, policyPending: false };
  return { ...settings, enabled: settings.enabled && ![...holds].some((edit) => edit.enabled === false), policyPending: true };
}

function beginEdit(id, edit) {
  const holds = pending.get(id) ?? new Set();
  const token = { enabled: edit.enabled };
  holds.add(token);
  pending.set(id, holds);
  for (const listener of pendingListeners) listener(id, false);
  return () => {
    holds.delete(token);
    if (!holds.size) pending.delete(id);
    for (const listener of pendingListeners) listener(id, true);
  };
}

export async function saveVoiceSettings(account, edit, { useInitialPermissions = false } = {}) {
  if (!account?.current()) return false;
  const finishEdit = beginEdit(account.id, edit);
  try {
    return await updateUiState(voiceSettingsAddress(account.id), (value) => {
      const held = settingsFrom(value);
      const defaults = useInitialPermissions && !held.revision ? initialPermissions : {};
      return settingsFrom({ ...held, ...edit, version: VERSION, revision: held.revision + 1,
        announcements: { ...held.announcements, ...validSpokenUpdates(edit.announcements) },
        permissions: { ...defaults, ...held.permissions, ...validVoicePermissions(edit.permissions) } });
    }, account.current);
  } finally {
    finishEdit();
  }
}
