import { isVoiceModelName } from "./descriptor.js";
import { validVoicePermissions, VOICE_PERMISSION_ROWS } from "./permissionRows.js";
import { isVoiceServiceBinding, isVoiceServiceId, sameVoiceProvider, voiceProviderKey } from "./serviceIdentity.js";
import { spokenUpdateChoices, validSpokenUpdates } from "./updateRows.js";

const choices = (choose) => Object.fromEntries(VOICE_PERMISSION_ROWS.map((row) => [row.key, choose(row)]));
export const initialPermissions = choices(({ initial }) => initial);
export function copyVoicePermissions(source) {
  const valid = validVoicePermissions(source);
  return choices(({ key, initial }) => valid[key] ?? (initial === "never" ? "never" : "ask"));
}

export function providerChoice(provider) {
  const { deviceId, model, serviceId, binding } = provider ?? {};
  if (typeof deviceId !== "string" || !deviceId || deviceId.length > 128 || !isVoiceModelName(model)) return null;
  if (serviceId === undefined && binding === undefined) return { deviceId, model };
  return isVoiceServiceId(serviceId) && isVoiceServiceBinding(binding) ? { deviceId, model, serviceId, binding } : null;
}

const savedRevision = (value) => Number.isSafeInteger(value) && value > 0 ? value : 0;
const settingsFields = (saved) => ({
  revision: savedRevision(saved.revision),
  enabled: saved.enabled === true,
  provider: providerChoice(saved.provider),
  announcements: spokenUpdateChoices(saved.announcements),
});

export function legacySettings(value) {
  const saved = value?.version === 1 ? value : {};
  return { ...settingsFields(saved), version: 1, provider: providerChoice(saved.provider?.serviceId ? null : saved.provider),
    shareAcrossDevices: saved.shareAcrossDevices === true, permissions: validVoicePermissions(saved.permissions) };
}

function currentService(provider, policies) {
  const saved = policies?.[voiceProviderKey(provider)];
  return { permissions: saved ? copyVoicePermissions(saved.permissions) : { ...initialPermissions },
    shareAcrossDevices: saved?.shareAcrossDevices === true,
    debugGrant: provider?.binding && isVoiceServiceBinding(saved?.debugGrant) ? saved.debugGrant : null };
}

export function serviceSettings(saved) {
  const version = saved?.version === 2 ? saved : {};
  const fields = settingsFields(version);
  return { ...fields, ...currentService(fields.provider, version.policies), version: 2,
    migratedLegacy: version.migratedLegacy === true,
    configuredServices: Object.values(version.policies ?? {}).map((policy) => providerChoice(policy?.provider)).filter(Boolean) };
}

function policyChanged(held, edit) {
  return Object.hasOwn(edit, "target") && !sameVoiceProvider(held.provider, edit.target);
}

const editedUpdates = (held, edit) => ({ ...held.announcements, ...validSpokenUpdates(edit.announcements) });

function editLegacy(held, edit, useInitialPermissions) {
  const defaults = useInitialPermissions && !held.revision ? initialPermissions : {};
  return legacySettings({ ...held, ...edit, version: 1, revision: held.revision + 1,
    announcements: editedUpdates(held, edit), permissions: { ...defaults, ...held.permissions, ...validVoicePermissions(edit.permissions) } });
}

export function migrateLegacyPolicy(held, provider, previousPolicies) {
  if (provider?.serviceId !== "legacy" || !sameVoiceProvider(held.provider, { deviceId: provider.deviceId, model: provider.model })) return null;
  const { revision, enabled, announcements, permissions, shareAcrossDevices } = held;
  const policies = { ...previousPolicies };
  delete policies[voiceProviderKey(held.provider)];
  policies[voiceProviderKey(provider)] = { provider, permissions: copyVoicePermissions(permissions), shareAcrossDevices };
  return { version: 2, revision: revision + 1, enabled, provider, announcements, policies, migratedLegacy: true };
}

function servicePolicy(policies, provider, edit) {
  const held = currentService(provider, policies);
  const source = policies[voiceProviderKey(edit.copyFrom)];
  if (edit.copyFrom && !source) return null;
  const permissions = source ? copyVoicePermissions(source.permissions)
    : { ...held.permissions, ...validVoicePermissions(edit.permissions) };
  const debugGrant = editedDebugGrant(held, edit.localDebug);
  return { provider, permissions, shareAcrossDevices: edit.shareAcrossDevices ?? held.shareAcrossDevices,
    ...(debugGrant && { debugGrant }) };
}

function editedDebugGrant({ debugGrant }, edit) {
  if (edit === false) return null;
  return edit === true ? debugGrant ?? crypto.randomUUID() : debugGrant;
}

function validDebugEdit(held, edit) {
  if (!Object.hasOwn(edit, "localDebug")) return true;
  return typeof edit.localDebug === "boolean" && held.provider?.binding && sameVoiceProvider(held.provider, edit.target)
    && !Object.hasOwn(edit, "provider") && !edit.copyFrom;
}

function editService(saved, held, provider, edit) {
  const policies = { ...saved?.policies };
  const policy = servicePolicy(policies, provider, edit);
  if (!policy || (edit.enabled === true && !provider)) return null;
  if (provider) policies[voiceProviderKey(provider)] = policy;
  const sameProvider = sameVoiceProvider(provider, held.provider);
  const enabled = sameProvider && (edit.enabled ?? held.enabled);
  return { version: 2, revision: held.revision + 1, provider, policies, enabled, announcements: editedUpdates(held, edit),
    ...(sameProvider && held.migratedLegacy && { migratedLegacy: true }) };
}

export function editVoiceRecord([old, saved], edit, useInitialPermissions) {
  const legacy = legacySettings(old);
  const held = saved ? serviceSettings(saved) : legacy;
  if (policyChanged(held, edit) || !validDebugEdit(held, edit)) return null;
  const provider = Object.hasOwn(edit, "provider") ? providerChoice(edit.provider) : held.provider;
  if (!saved && !provider?.serviceId && !edit.selectService) return [editLegacy(held, edit, useInitialPermissions)];
  return editBoundRecords(saved, legacy, held, provider, edit);
}

function editBoundRecords(saved, legacy, held, provider, edit) {
  const prior = saved ?? { policies: held.provider ? { [voiceProviderKey(held.provider)]: {
    provider: held.provider, permissions: held.permissions, shareAcrossDevices: held.shareAcrossDevices,
  } } : {} };
  const next = editService(prior, held, provider, edit);
  if (!next) return null;
  const switching = Object.hasOwn(edit, "provider") && !sameVoiceProvider(provider, held.provider);
  const disableLegacy = legacy.enabled && (switching || edit.enabled === false);
  return [disableLegacy ? { ...legacy, enabled: false, revision: legacy.revision + 1 } : undefined, next];
}
