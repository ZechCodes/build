// Account-scoped saved hints and in-memory prepared grants. Only discovery or
// hosted renewal can turn a persisted address back into an authenticated wire.
import { createAutomaticHistory } from "./automaticHistory.js";
import { App } from "../appState.js";
import { writeAccountId } from "./writeOperationRuntime.js";
import { readUiRecord, subscribeUiRecords } from "./localUiStore.js";
import { updateUiState, uiAddress } from "./localUiState.js";
import { createHttpConnectionPreferences, httpRecoveryDevices, sameHttpDevice } from "./httpConnectionPreferences.js";
import { createBridgeDiscovery } from "./httpDiscovery.js";
import { createBrowserHttpEndpoint } from "./httpBrowserEndpoint.js";
import { openSavedBrowserGrant } from "./httpBrowserRecovery.js";
import { createDesktopHttpEndpoint, desktopHttpValue } from "./httpDesktopEndpoint.js";
import { createHttpRoutes } from "./httpRoutes.js";
import { canonicalBridgeOrigin, httpFailure } from "./httpEndpoint.js";
import { optionBinding } from "./registeredHttps.js";
import { choiceForOption, connectionOptions } from "./deviceTransportSelection.js";
import { automatic, createConnectionChoices, pairingOf, restoringChoice } from "./connectionChoices.js";
export { onConnectionChoicesChanged } from "./connectionChoices.js";

let runtime = null;
let routes = null;
const prepared = new Map();
const endpoints = new Set();
const listeners = new Set();
const native = () => globalThis.window?.buildBridgeHttp || null;
const announce = () => listeners.forEach((listener) => listener());
const discard = (item) => {
  item?.grant?.close();
  if (item?.handle) void native()?.close(item.handle);
};

const settingFields = ({ deviceId, origin, selected, fingerprint }) => ({
  deviceId, origin, selected, ...(fingerprint && { fingerprint }),
});
const accountConnections = (record, accountId) =>
  record?.accountId === accountId && Array.isArray(record.connections) ? record.connections : [];

async function readPreference(address, accountId, current) {
  const cache = (await readUiRecord(address))?.value;
  const api = native();
  if (!api?.settingsRead) return cache;
  const saved = desktopHttpValue(await api.settingsRead());
  const local = accountConnections(cache, accountId).filter((row) => row?.deviceId);
  if (!current()) throw httpFailure("scope_ended");
  if (!saved) {
    for (const row of local) {
      const setting = settingFields(row);
      desktopHttpValue(await api.settingsWrite({ accountId, deviceId: setting.deviceId, setting }));
    }
    return cache;
  }
  if (saved.accountId !== accountId) throw httpFailure("sign_in");
  const value = { accountId, connections: saved.connections.map((setting) =>
    local.find((row) => row.deviceId === setting.deviceId && sameStoredSetting(row, setting)) || setting) };
  await updateUiState(address, () => value, current);
  return value;
}

async function persistNativePreference(accountId, deviceId, replacement, expected, current) {
  const api = native();
  if (!api?.settingsWrite || expected && (expected.fingerprint || !replacement?.fingerprint)) return true;
  if (!current()) throw httpFailure("scope_ended");
  return desktopHttpValue(await api.settingsWrite({
    accountId, deviceId,
    setting: replacement ? settingFields(replacement) : null,
    ...(expected && { expected: settingFields(expected) }),
  }));
}

async function writePreference(address, value, { deviceId, expected }, current) {
  const replacement = value.connections.find((row) => row.deviceId === deviceId);
  if (!await persistNativePreference(value.accountId, deviceId, replacement, expected, current)) return false;
  let committed = false;
  const applied = await updateUiState(address, (previous) => {
    const saved = accountConnections(previous, value.accountId);
    const old = saved.find((row) => row?.deviceId === deviceId);
    if (expected && !sameStoredSetting(old, expected)) return previous;
    const retained = saved.filter((row) => row?.deviceId !== deviceId);
    if (replacement) retained.push(replacement);
    if (retained.length > 16) return previous;
    committed = true;
    return { accountId: value.accountId, connections: retained };
  }, current);
  return committed && applied;
}

function sameStoredSetting(stored, expected) {
  return stored?.selected === expected.selected && stored.origin === expected.origin
    && stored.fingerprint === expected.fingerprint;
}

export function configureHttpManifest(manifest) { routes = createHttpRoutes(manifest); }
export const httpResourceRoutes = () => { if (!routes) throw httpFailure("unsupported"); return routes; };
export const onHttpPreferencesChanged = (listener) => { listeners.add(listener); return () => listeners.delete(listener); };
export const httpPreferenceFor = (deviceId) =>
  runtime?.current() ? runtime.preferences.forDevice(deviceId) : null;

function listedDevice(deviceId) {
  const policy = App.deviceTransportPolicy;
  if (policy && policy.accountId !== writeAccountId()) return null;
  return App.devices.find((row) => row.id === deviceId && row.approved !== false);
}

const pendingChoice = () => writeAccountId() ? restoringChoice : { id: "webrtc" };

function optionsFor(device, preference, existing) {
  if (!device) return connectionOptions(null, null, true, automatic);
  const policyAware = App.deviceTransportPolicy?.policyAware ?? App.devices.some((row) => Object.hasOwn(row, "transport"));
  const held = runtime?.current() ? runtime : null;
  // The development shell has no account settings to restore. Preserve its
  // WebRTC recovery without granting access to an unscoped HTTP route.
  const choice = held ? held.choices.forDevice(device, existing) : pendingChoice();
  const model = connectionOptions(device, preference, policyAware, choice, held?.history);
  if (!held?.choices.unavailable) return model;
  return { ...model, selection: { ...model.selection, storageUnavailable: true } };
}

const choiceScope = (device) => JSON.stringify([writeAccountId(), App.accountEpoch, pairingOf(device)]);

export function connectionOptionsFor(deviceId) {
  const device = listedDevice(deviceId);
  const model = optionsFor(device, httpPreferenceFor(deviceId));
  if (!device) return model;
  const pairing = choiceScope(device);
  return { ...model, options: model.options.map((option) => ({ ...option, pairing })) };
}

// During a change read the old choice can sustain a live session, but
// cannot authorize a fresh dial. The read outcome rechecks every affected device.
export const deviceTransportFor = (deviceId, { existing = false } = {}) =>
  optionsFor(listedDevice(deviceId), httpPreferenceFor(deviceId), existing).selection;

export function chooseAutomaticRoute(deviceId, selection, route) {
  const device = listedDevice(deviceId);
  const active = deviceTransportFor(deviceId);
  if (!device || active.automaticKey !== selection.automaticKey
      || !active.automaticRoutes?.some((item) => item.key === route.key)) throw httpFailure("scope_ended");
  accountRuntime().history.choose(device, selection, route);
}

export async function rememberAutomaticRoute(deviceId, route) {
  const device = listedDevice(deviceId);
  if (!device || !runtime?.current() || deviceTransportFor(deviceId).key !== route.key) return;
  // The WebRTC-only plan skips the race. Record its winner too so that
  // receiving the first Direct address preserves the live connection.
  if (route.automaticKey && !route.automaticRoutes) runtime.history.choose(device, route, route);
  // Older listings still need live-session continuity, but their hints
  // must not be persisted without a pairing generation.
  if (device.pairing_generation) await runtime.history.remember(device, route);
}

export function cachedTerminalTransport(deviceId, activeKey) {
  const selection = deviceTransportFor(deviceId);
  if (activeKey !== undefined && activeKey !== selection.key) return undefined;
  if (selection.kind !== "http") return undefined;
  const cached = runtime?.current() && runtime.terminalModes.get(deviceId);
  return cached?.key === selection.key ? cached.mode : "unknown";
}

// Relay presence cannot retire a live HTTPS session during a settings
// reread. New attempts still require the fresh selection in connectOnce.
export const usesHttp = (deviceId) => deviceTransportFor(deviceId, { existing: true }).kind === "http";
const includesHttp = (selection) => selection.kind === "http" || !!selection.automaticRoutes;
export const canTryHttp = (deviceId) => includesHttp(deviceTransportFor(deviceId));
export const httpRecoveryCandidates = (devices) =>
  httpRecoveryDevices(devices, (id) => includesHttp(deviceTransportFor(id, { existing: true })));

export async function restoreHttpConnections() {
  const accountId = writeAccountId();
  if (!accountId) return;
  if (runtime?.accountId === accountId && runtime.epoch === App.accountEpoch && !runtime.choices.failed) return runtime.ready;
  resetHttpConnections();
  const epoch = App.accountEpoch;
  let held;
  const current = () => runtime === held && App.accountEpoch === epoch && writeAccountId() === accountId;
  const address = uiAddress({ entityId: accountId, view: "account", kind: "http-connections" });
  const preferences = createHttpConnectionPreferences({ accountId, isCurrent: current,
    read: () => readPreference(address, accountId, current),
    write: (value, change) => writePreference(address, value, change, current),
  });
  const discovery = createBridgeDiscovery({ issuer: location.origin, accountId, isCurrent: current });
  const terminalAddress = uiAddress({ entityId: accountId, view: "account", kind: "projected-http-terminal" });
  held = { accountId, epoch, current, preferences, discovery, terminalAddress,
    projected: new Map(), reverify: new WeakSet(), terminalModes: new Map() };
  held.history = createAutomaticHistory(accountId, current);
  held.choices = createConnectionChoices({ accountId, current, preferences, announce });
  runtime = held;
  held.stopTerminalWatch = subscribeUiRecords(terminalAddress, () => {
    void readTerminalModes(held).then(() => { if (current()) announce(); });
  });
  held.ready = Promise.all([preferences.restore().then(held.choices.restore), readTerminalModes(held), held.history.restore()]);
  try {
    await held.ready;
  } catch (error) {
    if (current()) resetHttpConnections();
    throw error;
  }
  if (current()) announce();
}

const accountRuntime = () => {
  if (!runtime?.current()) throw httpFailure("authentication");
  return runtime;
};

export async function beginHttpDiscovery(input) {
  const origin = canonicalBridgeOrigin(input);
  httpResourceRoutes();
  await restoreHttpConnections();
  const held = accountRuntime();
  const api = native();
  if (!api) return { navigateTo: await held.discovery.begin(origin) };
  const identity = desktopHttpValue(await api.discover(origin));
  if (!held.current() || identity.origin !== origin) { void api.close(identity.handle); throw httpFailure("scope_ended"); }
  discard(prepared.get(identity.deviceId));
  prepared.set(identity.deviceId, { identity, handle: identity.handle });
  return { identity };
}

export async function completeHttpDiscovery(challengeId) {
  httpResourceRoutes();
  await restoreHttpConnections();
  const held = accountRuntime();
  const grant = await held.discovery.complete(challengeId);
  if (!held.current()) { grant.close(); throw httpFailure("scope_ended"); }
  discard(prepared.get(grant.identity.deviceId));
  prepared.set(grant.identity.deviceId, { identity: grant.identity, grant });
  return grant.identity;
}

async function readTerminalModes(held) {
  const modes = (await readUiRecord(held.terminalAddress))?.value;
  if (held.current()) held.terminalModes = new Map(Array.isArray(modes) ? modes : []);
}

async function rememberProjectedTerminalMode(held, deviceId, selection, mode, active) {
  const cached = held.terminalModes.get(deviceId);
  if (cached?.key === selection.key && cached.mode === mode) return false;
  const applied = await updateUiState(held.terminalAddress, (previous) => {
    const next = new Map(previous || []);
    next.set(deviceId, { key: selection.key, mode });
    return [...next];
  }, active);
  if (applied) await readTerminalModes(held);
  return applied;
}

export async function rememberHttpTerminalMode(deviceId, mode, current, selection = deviceTransportFor(deviceId)) {
  const held = runtime;
  if (!held?.current()) return;
  const active = () => held.current() && current() && deviceTransportFor(deviceId).key === selection.key;
  if (await rememberProjectedTerminalMode(held, deviceId, selection, mode, active) && active()) announce();
}

function checkedChoice(device, option, preference) {
  if (!option) throw httpFailure("binding_mismatch");
  if (option.id === "automatic") return choiceForOption(option);
  const offered = optionsFor(device, preference).options.find((row) => row.id === option.id);
  if (offered?.state !== "ready" || option.pairing !== choiceScope(device)) throw httpFailure("binding_mismatch");
  const choice = choiceForOption(offered);
  if (!choice || JSON.stringify(choice) !== JSON.stringify(choiceForOption(option))) throw httpFailure("binding_mismatch");
  return choice;
}

// Opening the picker also refreshes presence. A cache read creates a new
// object even when the pairing, policy and addresses are unchanged.
const listingBinding = (device) => device && JSON.stringify([pairingOf(device), device.transport, device.http_endpoints]);

async function saveChoice(held, device, choice) {
  const binding = listingBinding(device);
  const active = () => held.current() && listingBinding(listedDevice(device.id)) === binding;
  await held.choices.save(device, choice, active);
  held.history.retire(device.id);
}

// Keep is a disclosure acknowledgement for the already selected route.
// Leave its live session, prepared grant and retry schedule alone.
export async function keepConnection(deviceId, option) {
  const held = accountRuntime();
  const device = listedDevice(deviceId);
  const preference = held.preferences.forDevice(deviceId);
  const model = optionsFor(device, preference);
  if (!model.needsConsent || model.selection.kind !== "http" || model.selectedId !== option.id) {
    throw httpFailure("binding_mismatch");
  }
  checkedChoice(device, option, preference);
  await held.choices.acknowledge(deviceId, () => held.current() && listedDevice(deviceId) === device);
}

export async function selectConnectionOption(deviceId, option, { removeAddress = false } = {}) {
  const held = accountRuntime();
  const device = listedDevice(deviceId);
  if (!device) throw httpFailure("authentication");
  const previous = held.preferences.forDevice(deviceId);
  const replace = !removeAddress || connectionOptionsFor(deviceId).selectedId === "manual";
  const choice = replace && checkedChoice(device, option, previous);
  // Other windows react to the choice immediately. Finish the address
  // write first so they read the matching setting, even on desktop.
  if (removeAddress) await held.preferences.forget(deviceId);
  else if (previous) await syncLegacyPreference(held.preferences, previous, option);
  if (choice) await saveChoice(held, device, choice);
  discard(prepared.get(deviceId));
  prepared.delete(deviceId);
  announce();
}

// Preserve the old desktop and browser setting for Add by URL, including
// its renewal hint. Current clients always resolve the scoped choice first.
async function syncLegacyPreference(preferences, previous, option) {
  if (option.origin === previous.origin && previous.selected !== "http" && !await preferences.selectHttp(previous)) throw httpFailure("busy");
  if (!option.origin && previous.selected === "http" && !await preferences.selectWebRtc(previous.deviceId)) throw httpFailure("busy");
}

const disclosures = new WeakMap();

function optionForIdentity(identity) {
  const device = listedDevice(identity.deviceId);
  if (!device) throw httpFailure("authentication");
  if (device.fingerprint && device.fingerprint !== identity.fingerprint) throw httpFailure("wrong_bridge");
  const preference = { ...identity, selected: "http" };
  const offered = optionsFor(device, preference).options.find((row) => row.origin === identity.origin && row.state === "ready");
  if (!offered) throw httpFailure("binding_mismatch");
  return { ...offered, pairing: choiceScope(device) };
}

// The verified identity object belongs to one discovery. A fresh listing
// after confirmation must still match exactly what this sheet disclosed.
export function captureHttpDisclosure(identity) {
  const offered = optionForIdentity(identity);
  disclosures.set(identity, offered);
  return offered.reader;
}

export async function selectHttpConnection(identity) {
  const held = accountRuntime();
  const offered = disclosures.get(identity) ?? optionForIdentity(identity);
  const device = listedDevice(identity.deviceId);
  if (!device) throw httpFailure("authentication");
  const choice = checkedChoice(device, offered, { ...identity, selected: "http" });
  if (!await held.preferences.selectHttp(identity)) throw httpFailure("busy");
  await saveChoice(held, device, choice);
  const selection = deviceTransportFor(device.id);
  if (selection.source === offered.id && selection.source !== "manual" && selection.origin === identity.origin) {
    rememberProjectedGrant(held, selection, identity);
  }
}

// Called only for an authenticated complete list, never for cache eviction.
export async function forgetRetiredChoices(devices, current) {
  if (runtime?.current()) await Promise.all([
    runtime.choices.prune(devices, current), runtime.history.prune(devices, current),
  ]);
}

export function retireHttpSelection(deviceId) {
  discard(prepared.get(deviceId));
  prepared.delete(deviceId);
  runtime?.history.retire(deviceId);
  for (const [key, item] of runtime?.projected ?? []) {
    if (item.preference.deviceId === deviceId) runtime.projected.delete(key);
  }
  for (const endpoint of endpoints) {
    if (endpoint.identity.deviceId === deviceId) endpoint.close();
  }
}

export async function forgetHttpConnection(deviceId) {
  retireHttpSelection(deviceId);
  const held = runtime;
  if (held?.current()) await Promise.all([
    held.preferences.forget(deviceId), held.choices.forget(deviceId), held.history.forget(deviceId),
  ]);
  announce();
}

export function discardHttpDiscovery(identity) {
  if (prepared.get(identity.deviceId)?.identity !== identity) return;
  discard(prepared.get(identity.deviceId)); prepared.delete(identity.deviceId);
}

const projectionKey = (deviceId, selection) => JSON.stringify([deviceId, selection.optionId]);

function projectedPreference(held, deviceId, selection) {
  const saved = held.projected.get(projectionKey(deviceId, selection));
  if (saved?.key === selection.key) return saved.preference;
  const preference = { deviceId, origin: selection.origin, fingerprint: selection.fingerprint, ...optionBinding(selection) };
  held.projected.set(projectionKey(deviceId, selection), { key: selection.key, preference });
  return preference;
}

export async function httpEndpointFor(deviceId, isCurrent, selection = deviceTransportFor(deviceId), signal) {
  const held = accountRuntime();
  const eligible = (existing = false) => {
    const active = deviceTransportFor(deviceId, { existing });
    if (!signal) return active.key === selection.key;
    return !signal.aborted && active.automaticRoutes?.some((route) => route.key === selection.key);
  };
  if (selection.kind !== "http" || !isCurrent() || !eligible()) {
    throw httpFailure("scope_ended");
  }
  const projected = selection.source !== "manual";
  let preference = projected
    ? projectedPreference(held, deviceId, selection) : held.preferences.forDevice(deviceId);
  const activePreference = () => projected
    ? held.projected.get(projectionKey(deviceId, selection))?.preference : held.preferences.forDevice(deviceId);
  const current = () => held.current() && isCurrent() && eligible(true)
    && activePreference() === preference;
  const remember = async (identity) => {
    if (!current()) throw httpFailure("scope_ended");
    if (!matchesOption(identity, preference) || !sameHttpDevice(preference, identity)) throw httpFailure("wrong_bridge");
    if (matchesPreference(identity, preference) && !(identity.fingerprint && !preference.fingerprint)) return;
    const next = projected ? rememberProjectedGrant(held, selection, identity)
      : await held.preferences.rememberAuthority(preference, identity, current);
    if (!next) throw httpFailure("scope_ended");
    preference = next;
  };
  return openHttpEndpoint(held, preference, current, remember, () => preference, selection.wssOnly, signal);
}

function rememberProjectedGrant(held, selection, { deviceId, origin, fingerprint, familyId, endpointEpoch }) {
  const preference = { deviceId, origin, fingerprint, familyId, endpointEpoch, ...optionBinding(selection) };
  held.projected.set(projectionKey(deviceId, selection), { key: selection.key, preference });
  return preference;
}

async function openHttpEndpoint(held, preference, current, remember, latestPreference, wssOnly, signal) {
  const api = native();
  if (wssOnly && !api && /\bElectron\//.test(navigator.userAgent)) throw httpFailure("desktop_update_required");
  const deviceId = preference.deviceId;
  const candidate = prepared.get(deviceId);
  const ready = matchesPreference(candidate?.identity, preference) ? candidate : null;
  if (ready) prepared.delete(deviceId);
  const hint = held.reverify.has(preference) ? { ...preference, familyId: undefined } : preference;
  const endpoint = api
    ? await nativeEndpoint(api, ready, hint, current, remember, wssOnly)
    : await browserEndpoint(held, ready, hint, current, remember, signal);
  if (!current()) { endpoint.close(); throw httpFailure("scope_ended"); }
  const open = endpoint.open;
  endpoint.open = async (range) => {
    try {
      const opening = await open(range);
      held.reverify.delete(latestPreference());
      return opening;
    } catch (error) {
      if (error.code === "opening_refused" && current()) held.reverify.add(latestPreference());
      throw error;
    }
  };
  endpoints.add(endpoint);
  const close = endpoint.close;
  endpoint.close = () => { endpoints.delete(endpoint); close(); };
  return endpoint;
}

const matchesOption = (identity, preference) => !preference.optionId || (
  (identity.optionId ?? "legacy") === preference.optionId && identity.endpointEpoch === preference.endpointEpoch
);

const matchesPreference = (identity, preference) => identity && sameHttpDevice(preference, identity)
  && matchesOption(identity, preference)
  && identity.familyId === preference.familyId && identity.endpointEpoch === preference.endpointEpoch;

async function nativeSavedIdentity(api, preference, current, wssOnly) {
  const { deviceId, origin, endpointEpoch, familyId, fingerprint, optionId } = preference;
  const pin = fingerprint && { fingerprint };
  if (familyId) {
    const result = await api.resume({ deviceId, origin, endpointEpoch, familyId, ...pin, ...(optionId && { optionId }) });
    if (result?.error?.code !== "unauthorized") return desktopHttpValue(result);
  }
  if (!current()) throw httpFailure("scope_ended");
  if (!api.discoverSaved) throw httpFailure(wssOnly ? "desktop_update_required" : "incompatible_transport");
  return desktopHttpValue(await api.discoverSaved(origin, { deviceId, ...pin, ...optionBinding(preference) }));
}

async function nativeEndpoint(api, ready, preference, current, remember, wssOnly) {
  const identity = ready?.identity || await nativeSavedIdentity(api, preference, current, wssOnly);
  try { await remember(identity); }
  catch (error) { void api.close(identity.handle); throw error; }
  return createDesktopHttpEndpoint({ api, identity, isCurrent: current });
}

async function browserEndpoint(held, ready, preference, current, remember, signal) {
  const devices = App.devices.map((row) => row.id).filter(usesHttp);
  if (!devices.includes(preference.deviceId)) devices.unshift(preference.deviceId);
  const grant = ready?.grant || await openSavedBrowserGrant({
    identity: preference, accountId: held.accountId, devices, current, signal,
  });
  try { await remember(grant.identity); }
  catch (error) { grant.close(); throw error; }
  return createBrowserHttpEndpoint({ grant, isCurrent: current });
}

export function resetHttpConnections() {
  runtime?.stopTerminalWatch();
  runtime?.choices.close();
  for (const endpoint of [...endpoints]) endpoint.close();
  for (const item of prepared.values()) discard(item);
  prepared.clear();
  runtime = null;
}
