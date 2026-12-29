import { App } from "../../appState.js";
import { knownDeviceContext, captureDeviceGreeting } from "../deviceContexts.js";
import { deleteCached, mergeCachedRecordsTogether, readCached, subscribeCache } from "../localCache.js";
import { isVoiceModelName } from "./descriptor.js";
import { BUILD_VOICE_ADAPTER, isVoiceServiceAdapter, isVoiceServiceBinding, isVoiceServiceId, voiceServiceChoice } from "./serviceIdentity.js";
import { migrateVoiceService } from "./settings.js";

export const voiceServicesAddress = (accountId, deviceId) =>
  ({ deviceId, entityId: accountId, kind: "voice-services" });
const orderAddress = (accountId, deviceId) => ({ ...voiceServicesAddress(accountId, deviceId), kind: "voice-services-order" });

const states = new Set(["unchecked", "ready", "not_running", "starting", "busy", "incompatible", "unsafe"]);
const transports = new Set(["socket", "port"]);
const checkedAt = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;

function knownState(state, checked_at, compatible) {
  if (!compatible || !states.has(state)) return "incompatible";
  if (state === "unchecked") return state;
  return typeof checked_at === "string" && checkedAt.test(checked_at) && Number.isFinite(Date.parse(checked_at)) ? state : null;
}

function serviceRow(row) {
  const { id, name, binding, adapter, transport_kind, checked_at } = row ?? {};
  if (!validIdentity(id, name, binding)) return null;
  const knownAdapter = isVoiceServiceAdapter(adapter) && (id !== "legacy" || adapter === "edgeinstant");
  const transport = transports.has(transport_kind) ? transport_kind : null;
  const state = knownState(row.state, checked_at, knownAdapter && transport !== null);
  if (!state) return null;
  return { id, name, binding, state, ...(knownAdapter && { adapter }), transport_kind: transport,
    checked_at: checkedTimestamp(checked_at) ? checked_at : null, ...serviceFeatures(adapter, row.features) };
}

const optionNames = new Set(["tools", "context", "announcements", "local_debug"]);
const logPath = (path) => typeof path === "string" && path.length <= 4096 && path.startsWith("/")
  && !/[\p{Cc}\p{Cf}]/u.test(path) ? path : null;

function serviceFeatures(adapter, options) {
  if (adapter !== BUILD_VOICE_ADAPTER || !Array.isArray(options) || options.length > optionNames.size) return {};
  const features = [...new Set(options.filter((feature) => optionNames.has(feature)))];
  return { features };
}

function validIdentity(id, name, binding) {
  return isVoiceServiceId(id) && isVoiceModelName(name) && isVoiceServiceBinding(binding);
}

const checkedTimestamp = (value) => typeof value === "string" && checkedAt.test(value);

const revisionOf = (revision) => Number.isSafeInteger(revision) && revision >= 0;

function validSnapshot({ bridge_epoch, revision, services, registration_error }, epoch) {
  return Boolean(epoch) && bridge_epoch === epoch && revisionOf(revision) && Array.isArray(services)
    && services.length <= 33 && typeof registration_error === "boolean";
}

export function voiceServicesSnapshot(value, epoch, localDebug = true) {
  if (!validSnapshot(value ?? {}, epoch)) return null;
  const { bridge_epoch, revision, services, registration_error } = value;
  const rows = services.map(serviceRow);
  if (rows.some((row, index) => !row || index > 0 && rows[index - 1].id >= row.id)) return null;
  const path = localDebug && logPath(value.debug_log_path);
  return { bridge_epoch, revision, registration_error, services: rows, ...(path && { debug_log_path: path }) };
}

export async function readVoiceServices(account, deviceId) {
  if (!account.current()) return null;
  const record = await readCached(voiceServicesAddress(account.id, deviceId));
  return account.current() ? readInventory(record?.value) : null;
}

// Older tabs read this cache directly. An incompatible state makes them
// refuse Start, including when they share a saved binding with a current tab.
function cacheService(row) {
  return row.adapter === BUILD_VOICE_ADAPTER ? { ...row, state: "incompatible", build_state: row.state } : row;
}

function readInventory(inventory) {
  if (!Array.isArray(inventory?.services)) return inventory ?? null;
  return { ...inventory, services: inventory.services.map(readCachedService) };
}

function readCachedService(row) {
  const { build_state, ...service } = row;
  if (service.adapter !== BUILD_VOICE_ADAPTER) return service;
  const state = knownState(build_state, service.checked_at, transports.has(service.transport_kind));
  return { ...service, state: state ?? "incompatible" };
}

export function forgetVoiceServices(account, deviceId) {
  if (!account?.current()) return;
  const still = () => account.current() && !App.devices.some(({ id }) => id === deviceId);
  void deleteCached([voiceServicesAddress(account.id, deviceId), orderAddress(account.id, deviceId)], { still }).catch(() => {});
}

const LIST_TIMEOUT_MS = 4000;
const pullInFlight = new Map();
const ownerOf = (account, deviceId) => JSON.stringify([account.id, deviceId]);

function captureServiceRead(account, deviceId) {
  const context = knownDeviceContext(deviceId);
  const greeting = captureDeviceGreeting(context, { allowLegacy: true });
  if (!greeting || !account.current()) return null;
  const session = context.session;
  const current = () => greeting.current() && account.current() && App.devices.some(({ id }) => id === deviceId);
  return { account, deviceId, session, support: session.voiceOffered?.(), current };
}

export async function refreshVoiceServices(account, deviceId, check = false) {
  const reading = captureServiceRead(account, deviceId);
  if (!reading) return;
  const key = ownerOf(account, deviceId);
  const prior = pullInFlight.get(key);
  if (prior?.current() && (prior.check || !check)) return prior.promise;
  const pull = { current: reading.current, check, promise: pullVoiceServices(reading, check) };
  pullInFlight.set(key, pull);
  try {
    return await pull.promise;
  } finally {
    if (pullInFlight.get(key) === pull) pullInFlight.delete(key);
  }
}

/** Use an eligible cached inventory or wait for one list on this Opening. */
export async function waitForVoiceServices(account, deviceId, { epoch, current }, signal, { acceptCached = () => true } = {}) {
  const answer = Promise.withResolvers();
  const stopped = AbortSignal.any([signal, AbortSignal.timeout(LIST_TIMEOUT_MS)]);
  const noAnswer = () => answer.reject(new Error("voice_unanswered"));
  const read = async () => {
    const inventory = await readVoiceServices(account, deviceId);
    if (!current()) throw new Error("scope_ended");
    return currentInventory(inventory, epoch) ? inventory : null;
  };
  let unsubscribe;
  stopped.addEventListener("abort", noAnswer, { once: true });
  try {
    stopped.throwIfAborted();
    const previous = await Promise.race([read(), answer.promise]);
    if (previous && acceptCached(previous)) return previous;
    const finish = async (confirmed) => {
      const latest = await read();
      if (latest && (confirmed || latest.revision !== previous?.revision)) answer.resolve(latest);
    };
    const checkCache = () => { void finish(false).catch(answer.reject); };
    unsubscribe = subscribeCache(voiceServicesAddress(account.id, deviceId), checkCache);
    checkCache();
    void refreshVoiceServices(account, deviceId).then(finish, checkCache).catch(answer.reject);
    return await answer.promise;
  } finally {
    unsubscribe?.();
    stopped.removeEventListener("abort", noAnswer);
  }
}

function currentInventory(inventory, epoch) {
  return inventory?.registry && inventory.selectable && inventory.bridge_epoch === epoch && Array.isArray(inventory.services);
}

const serviceEpoch = (session) => session.bridgeEpoch?.current()?.bridge_epoch;

function inventoryFeatures(support, localDebug) {
  return { tools: support.tools === true, announcements: support.announcements === true,
    buildOptions: support.buildOptions === true, ...(localDebug && { localDebug }) };
}

async function pullVoiceServices({ account, deviceId, session, support, current }, check) {
  const order = orderAddress(account.id, deviceId);
  const inventory = voiceServicesAddress(account.id, deviceId);
  const token = crypto.randomUUID();
  const admitted = await mergeCachedRecordsTogether([order], () => current() ? [{ token }] : null, { notify: false });
  if (!admitted || !current()) return;
  const addresses = [order, inventory];
  if (!support?.services) {
    await writeInventory(addresses, token, { registry: false }, current);
    return;
  }
  const selectable = support.boundSelection !== false;
  const localDebug = selectable && support.localDebug === true;
  const epoch = serviceEpoch(session);
  await rememberRegistrySupport(addresses, token, current, { selectable, localDebug, epoch });
  if (!selectable || !current()) return;
  const snapshot = await queryServices(session, check, current, epoch, localDebug);
  if (!snapshot) return;
  const accepted = await writeInventory(addresses, token, {
    ...snapshot, services: snapshot.services.map(cacheService), registry: true, selectable: true,
    ...inventoryFeatures(support, localDebug),
  }, current);
  if (accepted) await migrateListedLegacy(account, deviceId, snapshot.services, current);
  return accepted;
}

async function queryServices(session, check, current, epoch, localDebug) {
  const value = await session.call("voice.services.list", { check }, { timeoutMs: LIST_TIMEOUT_MS,
    assertCurrent: () => { if (!current()) throw new Error("scope_ended"); } });
  return voiceServicesSnapshot(value, epoch, localDebug);
}

async function migrateListedLegacy(account, deviceId, rows, current) {
  const legacy = rows.find(({ id, state }) => id === "legacy" && state !== "incompatible");
  if (legacy) await migrateVoiceService(account, voiceServiceChoice(deviceId, legacy), current);
}

async function writeInventory(addresses, token, next, current) {
  let accepted = false;
  let committed = false;
  await mergeCachedRecordsTogether(addresses, ([order, existing]) => {
    const held = existing?.value;
    accepted = current() && order?.value?.token === token && !isOlderInventory(next, held);
    if (!accepted || JSON.stringify(held) === JSON.stringify(next)) return null;
    return [null, next];
  }, { onCommit: () => { committed = true; } });
  return committed && accepted;
}

function isOlderInventory(next, held) {
  return next.registry && held?.registry && held.bridge_epoch === next.bridge_epoch && held.revision > next.revision;
}

function rememberRegistrySupport(addresses, token, current, support) {
  return mergeCachedRecordsTogether(addresses, ([order, inventory]) => {
    if (!current() || order?.value?.token !== token) return null;
    const updated = rememberedVoiceInventory(inventory?.value, support);
    return updated && [null, updated];
  });
}

function rememberedVoiceInventory(held, { selectable, localDebug, epoch }) {
  const dropPaths = held?.localDebug && (!localDebug || held.bridge_epoch !== epoch);
  if (held?.selectable === selectable && !dropPaths) return null;
  return { services: null, ...(dropPaths ? withoutDebugLocations(held) : held), registry: true, selectable };
}

function withoutDebugLocations(inventory) {
  const { localDebug, debug_log_path, ...held } = inventory;
  return held;
}
