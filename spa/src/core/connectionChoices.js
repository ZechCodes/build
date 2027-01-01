// Only the client's choice lives here. A saved address is never proof of
// registration, and the old account-wide notice is never proof of consent.
import { App } from "../appState.js";
import { choiceForOption, connectionOptions } from "./deviceTransportSelection.js";
import { randomToken } from "./idbRecords.js";
import { httpFailure } from "./httpEndpoint.js";
import { DEVICES_ADDRESS, readCachedMany } from "./localCache.js";
import { readUiRecord, subscribeUiRecords } from "./localUiStore.js";
import { uiAddress, updateUiState } from "./localUiState.js";

const encryptedFallback = Object.freeze(choiceForOption({ id: "automatic", encryptedOnly: true }));
export const automatic = Object.freeze({ id: "automatic" });
// Never authorize an unmarked route while the account's saved choice is unknown.
export const restoringChoice = Object.freeze({ id: "unavailable" });
export function pairingOf(device) {
  const keys = [device.fingerprint, device.transport_public_key_b64];
  // Keep the old key on older issuers. Never carry it to a new generation.
  if (device.pairing_generation !== undefined) keys.push(device.pairing_generation);
  return JSON.stringify(keys);
}
const rows = (value) => Array.isArray(value) ? value.filter(Boolean) : [];
const choiceMap = (stored) => new Map(rows(stored?.value).map((row) => [row.deviceId, row]));
// Acknowledging a disclosure repaints the picker in every window. It
// neither changes the route nor requires a fresh read of desktop settings.
const routeOf = (row) => row && JSON.stringify([row.pairing, row.writer, { ...row.choice, consentPending: undefined }]);
const listeners = new Set();
export const onConnectionChoicesChanged = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

// Upgrade only routes this client already had before boot. An empty record
// marks the migration complete even on a new client. Later listings can change
// eligibility but never turn Automatic into a pin.
async function previousListing(accountId, initial) {
  const [listing, policy] = await readCachedMany([DEVICES_ADDRESS, { ...DEVICES_ADDRESS, kind: "device-transport-policy" }]);
  if (policy?.value?.accountId === accountId) return rows(listing?.value);
  return policy && policy.value?.accountId !== accountId ? [] : initial;
}

async function migrate(accountId, preferences, initial) {
  const saved = [];
  for (const device of await previousListing(accountId, initial)) {
    if (device.approved === false) continue;
    const model = connectionOptions(device, preferences.forDevice(device.id), !!device.transport, null);
    if (model.selectedId === "automatic" || !model.selectedOption) continue;
    const choice = choiceForOption(model.selectedOption);
    if (!choice) continue;
    saved.push({ deviceId: device.id, pairing: pairingOf(device), choice: { ...choice, consentPending: true } });
  }
  return saved;
}

export function createConnectionChoices({ accountId, current, preferences, announce }) {
  const address = uiAddress({ entityId: accountId, view: "account", kind: "connection-choices" });
  const initial = App.deviceTransportPolicy && App.deviceTransportPolicy.accountId !== accountId ? [] : App.devices;
  const writer = randomToken();
  let saved = new Map();
  let state = "loading";
  let stop;
  let generation = 0;
  let latestRead;
  const settled = async () => {
    let read;
    do {
      read = latestRead;
      await read;
    } while (read !== latestRead);
    if (state !== "ready") throw httpFailure("busy");
  };
  const notifyRemote = (remote) => {
    for (const row of remote) {
      for (const listener of listeners) listener(row.deviceId);
    }
  };
  const readChoices = async (request, notify) => {
    try {
      const stored = await readUiRecord(address, { strict: true, waitForRecovery: true });
      return { stored };
    } catch (error) {
      if (!current() || request !== generation) return;
      // Missing IndexedDB and a store that stood down for this page cannot
      // answer on retry. Never migrate or persist a guess over an unread pin.
      if (error?.code === "storage_unavailable") {
        state = "unavailable";
        stop?.();
      } else {
        if (!notify) throw error;
        state = "failed";
      }
      if (notify) {
        announce();
        notifyRemote(App.devices.map(({ id }) => ({ deviceId: id })));
      }
    }
  };
  const refresh = async (notify) => {
    const request = ++generation;
    if (state === "ready") state = "refreshing";
    const read = await readChoices(request, notify);
    if (!read || !current() || request !== generation) return;
    const next = choiceMap(read.stored);
    // Local changes are already handled by chooseDeviceTransport, which
    // may be carrying a prepared discovery grant. Never start a second dial.
    const remote = notify ? [...next.values()].filter((row) =>
      row.writer !== writer && routeOf(saved.get(row.deviceId)) !== routeOf(row)) : [];
    if (remote.length) {
      await preferences.restore(new Set(remote.map((row) => row.deviceId)));
      if (!current() || request !== generation) return;
    }
    saved = next;
    state = "ready";
    if (notify) announce();
    notifyRemote(remote);
  };
  async function restore() {
    const read = await readChoices(generation, false);
    if (!read || !current()) return;
    if (!read.stored) {
      const migrated = await migrate(accountId, preferences, initial);
      await updateUiState(address, (value) => value ?? migrated, current);
    }
    if (!current()) return;
    stop = subscribeUiRecords(address, () => { latestRead = refresh(true); });
    await refresh(false);
  }
  async function change(deviceId, replacement, active = current, expected = null) {
    let stale = false;
    const written = await updateUiState(address, (previous) => {
      if (expected && !rows(previous).some((row) => row.deviceId === deviceId && routeOf(row) === routeOf(expected))) {
        stale = true;
        return previous;
      }
      const kept = rows(previous).filter((row) => row.deviceId !== deviceId);
      return replacement ? [...kept, replacement] : kept;
    }, active);
    if (stale || !active()) throw httpFailure("binding_mismatch");
    if (!written) throw httpFailure("busy");
    await settled();
    if (!current()) throw httpFailure("scope_ended");
  }
  return {
    restore, close: () => stop?.(),
    get failed() { return state === "failed"; },
    get unavailable() { return state === "unavailable"; },
    forDevice(device, existing) {
      if (state === "unavailable") return encryptedFallback;
      if (state !== "ready" && !(existing && state === "refreshing")) return restoringChoice;
      const row = saved.get(device.id);
      return row?.pairing === pairingOf(device) ? row.choice ?? restoringChoice : automatic;
    },
    save(device, choice, active) {
      return change(device.id, { deviceId: device.id, pairing: pairingOf(device), choice, writer }, active);
    },
    acknowledge(deviceId, active) {
      const row = saved.get(deviceId);
      const choice = { ...row.choice, consentPending: false };
      return change(deviceId, { ...row, choice }, active, row);
    },
    async prune(devices, isLatest) {
      const pairings = new Map(devices.map((device) => [device.id, pairingOf(device)]));
      const belongs = (row) => pairings.get(row.deviceId) === row.pairing;
      if ([...saved.values()].every(belongs)) return;
      const active = () => current() && isLatest() && App.devices === devices;
      await updateUiState(address, (previous) => rows(previous).filter(belongs), active);
      await settled();
    },
    async forget(deviceId) {
      if (saved.has(deviceId)) await change(deviceId, null);
    },
  };
}
