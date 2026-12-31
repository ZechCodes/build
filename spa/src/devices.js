// The device store, and the presence poll.
//
// Presence is the api's (spec rule 6): `GET /api/devices` is the only place a
// machine's status comes from — the relay says nothing about which machines are
// up — so this module re-reads it on a cadence while the app is open, and at
// once when the tab comes back to the front. Three things follow every read: a
// machine this client holds that the account no longer has at all is retired,
// a machine that is online with no live session is opened (a late device
// joining, or one that came back), and a machine this client holds that the
// account no longer lists online is marked away. A live connection failing is the other,
// faster signal, and it is the connection layer's (connection.js).

import { knownContexts, noteAccountPresence } from "./core/deviceContexts.js";
import { App } from "./app.js";
import { fetchDevices } from "./api.js";
import { rememberDeviceFilter } from "./core/deviceFilter.js";
import { deviceWentAway, openDeviceSessions, retireDevice, syncDeviceRecoveryPresence, syncHome } from "./connection.js";
import { DEVICES_ADDRESS, mergeCachedAtomically, mergeCachedTogether, readCachedMany, subscribeCache, takeCachedCount } from "./core/localCache.js";
import { forgetRetiredChoices } from "./core/httpConnections.js";
import { writeAccountId } from "./core/writeOperationRuntime.js";
import { trackBridgeUpdateDevices } from "./core/bridgeUpdates.js";
import { accountReadCadence, onPairingChanged, pairingsLandedIn } from "./core/pendingPairing.js";

const POLICY_ADDRESS = { ...DEVICES_ADDRESS, kind: "device-transport-policy" };
const deviceListAddresses = [DEVICES_ADDRESS, POLICY_ADDRESS];
const presenceOrder = (accountId) => ({ ...DEVICES_ADDRESS, kind: "device-presence-order", entityId: accountId || "" });

let presenceGeneration = 0;
const deviceListListeners = new Set();
let deviceReadGeneration = 0;
// Do not read `App` at module initialization: app.js imports the settings modal,
// which imports this module, so the object is still crossing that cycle here.
let latestDeviceRead = Promise.resolve([]);

/**
 * Take up the account list only from its committed cache record. The REST pull
 * below and another tab both come through this one path, so `App.devices` is a
 * projection of disk rather than a second rendering source.
 *
 * A mount read leaves an already-held list alone when the cache is empty. An
 * announcement clears it: the only announced missing record is an eviction or
 * account reset, and keeping the old account's devices then would be wrong.
 */
export function readCachedDevices({ clearMissing = false } = {}) {
  const generation = ++deviceReadGeneration;
  const epoch = App.accountEpoch;
  const accountId = writeAccountId();
  const read = readCachedMany(deviceListAddresses).then(async ([record, policyRecord]) => {
    if (generation !== deviceReadGeneration || epoch !== App.accountEpoch || accountId !== writeAccountId()) return App.devices;
    if (!record && !clearMissing) return App.devices;
    const devices = applyDeviceListing(record, policyRecord?.value, accountId);
    pairingsLandedIn(devices);
    trackBridgeUpdateDevices(devices);
    syncDeviceRecoveryPresence(devices);
    await forgetFilterOnMissingDevice();
    if (generation === deviceReadGeneration && epoch === App.accountEpoch) {
      for (const listener of [...deviceListListeners]) listener(devices);
    }
    return App.devices;
  });
  latestDeviceRead = read;
  return read;
}

function applyDeviceListing(record, policy, accountId) {
  const owned = !policy || policy.accountId === accountId;
  const cached = owned ? record?.value : null;
  App.deviceTransportPolicy = owned ? policy ?? null : null;
  App.devices = Array.isArray(cached) ? cached : [];
  return App.devices;
}

// Installed when the store module is imported, before any REST read can write.
// Cache writes announce synchronously after commit, so a writer can wait for
// the exact reread its own write started without applying its payload directly.
subscribeCache(DEVICES_ADDRESS, () => {
  void readCachedDevices({ clearMissing: true });
});

/** Hear the canonical list after a cache readback has applied it. */
export function onDevicesChanged(listener) {
  deviceListListeners.add(listener);
  return () => deviceListListeners.delete(listener);
}

export async function refreshDevices() {
  await pullAccountList();
  return App.devices;
}

/** The one REST read of the account list: fetched, committed to its cache
 *  record and taken back up. Presence and rendering use the committed rows. */
async function pullAccountList() {
  const generation = ++presenceGeneration;
  const accountEpoch = App.accountEpoch;
  const accountId = writeAccountId();
  const current = () => generation === presenceGeneration && accountEpoch === App.accountEpoch && accountId === writeAccountId();
  const [order, response] = await Promise.all([
    takeCachedCount(presenceOrder(accountId)),
    fetchDevices({ includeTransportPolicy: true }),
  ]);
  const devices = Array.isArray(response) ? response : response.devices;
  const policy = policyFromListing(response.transport_policy, devices, accountId, order);
  const committed = await mergeCachedTogether(deviceListAddresses, ([, previous]) => {
    if (!current() || previous?.accountId === accountId && previous.order > order) return null;
    return [devices, policy];
  });
  if (!committed || !current()) throw new Error("stale device presence read");
  await latestDeviceRead;
  if (accountId && current() && App.deviceTransportPolicy?.order === order) {
    await forgetRetiredChoices(App.devices, current);
  }
  if (!current()) throw new Error("stale device presence read");
  return App.devices;
}

function policyFromListing(policy, devices, accountId, order) {
  return {
    accountId, order,
    policyAware: Boolean(policy) || devices.some((device) => Object.hasOwn(device, "transport")),
    tunnelAccess: policy?.tunnel_access === true,
    promotionRevision: Number.isSafeInteger(policy?.promotion_revision) ? policy.promotion_revision : null,
  };
}

/** Commit a rename or revocation without replacing a newer account listing. */
async function changeCachedDevices(change) {
  const generation = ++presenceGeneration;
  const epoch = App.accountEpoch;
  const accountId = writeAccountId();
  let missing = false;
  await mergeCachedAtomically(DEVICES_ADDRESS, (value) => {
    if (presenceGeneration !== generation || epoch !== App.accountEpoch || accountId !== writeAccountId()) return null;
    missing = !Array.isArray(value);
    return missing ? null : change(value);
  });
  if (epoch !== App.accountEpoch || accountId !== writeAccountId()) throw new Error("device account changed");
  if (missing) return refreshDevices();
  await latestDeviceRead;
  return App.devices;
}

export const cacheRenamedDevice = (deviceId, name) => changeCachedDevices((devices) =>
  devices.map((device) => device.id === deviceId ? { ...device, name } : device));

export const cacheRevokedDevice = (deviceId) => changeCachedDevices((devices) =>
  devices.filter((device) => device.id !== deviceId));

/** A rail filtered to a device the account no longer lists would show nothing
 *  at all, with nothing on screen to say why. The account is what the picker is
 *  a filter over, so a device leaving it leaves the filter too, and only it. */
function forgetFilterOnMissingDevice() {
  const chosen = App.deviceFilter || [];
  const listed = chosen.filter(deviceFor);
  return listed.length === chosen.length ? Promise.resolve() : rememberDeviceFilter(listed);
}

/** The account's entry for one device, as the list last saw it. */
export const deviceFor = (deviceId) => App.devices.find((device) => device.id === deviceId) || null;

/**
 * The api-pinned transport key for a device — the E2EE trust anchor sessions
 * seal to (never the relay-pushed key). Unknown devices trigger one refresh
 * (e.g. approved in another tab); still-unknown devices return null and the
 * session layer refuses to connect to them.
 */
export async function pinnedDeviceTransportKey(deviceId) {
  const pinnedKey = () => deviceFor(deviceId)?.transport_public_key_b64 || null;
  const known = pinnedKey();
  if (known) return known;
  await refreshDevices();
  return pinnedKey();
}

/** How often the account's list is re-read while the app is open. The gate has
 *  a quicker one of its own (3 s) for the screen that is waiting on a machine;
 *  this is the cadence for an app that is already standing on one. A device the
 *  reader just approved is read for every second (core/pendingPairing.js). */
const PRESENCE_INTERVAL_MS = 15000;

let presenceTimer = null;
let presenceIntervalMs = PRESENCE_INTERVAL_MS;
let onVisibilityChange = null;

/** Arm the poll at the cadence this moment calls for. */
function armPresencePoll() {
  clearInterval(presenceTimer);
  const cadence = accountReadCadence(presenceIntervalMs);
  presenceTimer = setInterval(() => {
    // A pairing's second-by-second wait ending puts the poll back on its own.
    if (accountReadCadence(presenceIntervalMs) !== cadence) armPresencePoll();
    readPresence();
  }, cadence);
}

// An approve speeds a running poll up at once, and a pairing that landed or
// ran out slows it back down. Only a poll that is running: the gate stops this one while it
// holds the page and paces its own.
onPairingChanged(() => {
  if (presenceTimer !== null) armPresencePoll();
});

/**
 * Follow the account's presence while the app is open.
 *
 * Re-entrant: asking again re-arms the one poll rather than starting a second.
 * The gate stops it whenever it takes the app back — a poll left running would
 * open sessions behind a screen that is already asking for them.
 */
export function watchPresence({ intervalMs = PRESENCE_INTERVAL_MS } = {}) {
  stopWatchingPresence();
  presenceIntervalMs = intervalMs;
  armPresencePoll();
  // A tab that was in the background missed every tick: what it shows is as old
  // as the last one, so the first thing it does on the way back is read.
  onVisibilityChange = () => {
    if (document.visibilityState !== "hidden") readPresence();
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
}

/** Stop following it (the gate took the app back, the account signed out). */
export function stopWatchingPresence() {
  presenceGeneration += 1;
  clearInterval(presenceTimer);
  presenceTimer = null;
  if (onVisibilityChange) document.removeEventListener("visibilitychange", onVisibilityChange);
  onVisibilityChange = null;
}

/**
 * One read of the account's list, and everything that follows from it.
 *
 * A read that fails is news about nothing: the api is unreachable, which says
 * nothing about any machine, and marking them all away over a flaky network
 * would empty the app. The next tick reads again.
 */
export async function readPresence() {
  // What this client held when it asked: an answer can only retire these.
  const heldWhenAsked = new Set(knownContexts());
  let listed;
  try {
    listed = await pullAccountList();
  } catch {
    return null;
  }
  const retired = retireWhatTheAccountNoLongerHas(listed, heldWhenAsked);
  markWhatTheAccountNoLongerLists(retired);
  openDeviceSessions(); // a late device, a machine that came back, one paired elsewhere
  // Which device is home is what these statuses say: the picked device dropping
  // hands home to the first that is still online, and its coming back takes it
  // straight back.
  syncHome();
  return App.devices;
}

/**
 * Every machine this client held that the account has let go of, retired the
 * way an explicit removal retires it (connection.js `retireDevice`): the dial
 * called off, the peer and rendezvous closed, the context, its scope and its
 * chat repository gone, and every surface over it told it has no machine.
 *
 * This read is the one authority on which machines the account HAS, and only
 * about the machines held when it was asked:
 * - `GET /api/devices` answers every approved device the account owns, whole
 *   (no paging, no filter but approval), and this answer passed the generation
 *   and account guards: nothing newer was asked, and it is this account's.
 * - A machine is only ever learned of from an earlier api answer, so one held
 *   when this was asked was approved before the api answered, and its absence
 *   means it was revoked since. One that turned up while this was in flight
 *   (paired in another tab, which wrote the list) may be newer than this
 *   answer, so it waits for the next read.
 * - The committed list has to agree: a list another tab wrote over this one,
 *   still naming the machine, is not overruled here.
 *
 * Every other way the list changes — the cached record a mounting surface takes
 * up, another tab's write, an eviction announcing no record — is a projection
 * of disk that can be older than the account, so it only repaints; a read that
 * fails or is superseded says nothing about any machine at all.
 */
function retireWhatTheAccountNoLongerHas(listed, heldWhenAsked) {
  const named = new Set([...listed, ...App.devices].map((device) => device.id));
  const retired = new Set();
  for (const context of knownContexts()) {
    if (!heldWhenAsked.has(context) || named.has(context.deviceId)) continue;
    retireDevice(context.deviceId);
    retired.add(context.deviceId);
  }
  return retired;
}

/** Every machine this client is still holding that the account no longer calls
 *  online: its bridge stopped saying it was there. */
function markWhatTheAccountNoLongerLists(retired) {
  for (const context of knownContexts()) {
    if (retired.has(context.deviceId)) continue;
    const listedOnline = deviceFor(context.deviceId)?.status === "online";
    noteAccountPresence(context, listedOnline);
    if (!listedOnline) deviceWentAway(context.deviceId);
  }
}
