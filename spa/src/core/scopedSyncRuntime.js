// Runtime joins mounted registrations to the lock holder or a bounded-timeout
// worker. Cursor compare-and-swap protects competing recovery publications.
import { captureDeviceGreeting, liveContexts, onDeviceStateChanged } from "./deviceContexts.js";
import { bridgeApiVersion, bridgeCapabilities, onBridgeGreeted } from "./changeEvents.js";
import { supportsDeviceSync } from "./deviceSyncSupport.js";
import { createScopedSyncEngine } from "./scopedSyncEngine.js";
import { deviceSyncScope, registerScopedSync, projectSyncScope, trackedSyncScopes, scopeIsTracked } from "./scopedSyncRegistry.js";
import { broadcastScopedSyncWake, subscribeScopedSyncWakes, subscribeScopedSyncScopes } from "./scopedSyncRegistry.js";
import { trackVisibleRead } from "./visibleReadPriority.js";
import { subscribeCache } from "./localCache.js";
import { refreshScopedProjectColumns } from "./scopedProjectColumns.js";
import { refreshScopedTaskBody } from "./scopedTaskBody.js";
import { createScopedDeviceSyncCache } from "./scopedDeviceSyncCache.js";
import { createScopedTaskSyncCache } from "./scopedTaskSyncCache.js";

const engines = new Map();
const scopeDefinitions = {
  device: { capability: "device", storeFor: createScopedDeviceSyncCache, namedBy: () => true },
  project_tasks: { capability: "projectTasks", storeFor: createScopedTaskSyncCache,
    namedBy: (entry, item) => entry.scope.project_id === item.entity_id && Boolean(item.tasks) },
  task: { capability: "task", storeFor: createScopedTaskSyncCache,
    namedBy: (entry, item) => entry.projectId === item.entity_id
      && Boolean(item.tasks?.truncated || item.tasks?.task_ids?.includes(entry.scope.task_id)) },
};
const supported = (caps, scope, deviceId) => caps?.sync?.[scopeDefinitions[scope.kind]?.capability] === true
  && (scope.kind !== "device" || supportsDeviceSync(caps, bridgeApiVersion(deviceId)));
let runtime = null;
let subscriptions = [];
const deviceRegistrations = new Map();
let reconciling = false;

const browserLockAvailable = () => typeof globalThis.navigator?.locks?.request === "function";
export const scopedSyncWriter = () => Boolean(browserLockAvailable() && runtime?.ownsLock());
export const scopedSyncOwns = (deviceId, scope) => browserLockAvailable() && supported(bridgeCapabilities(deviceId), scope, deviceId)
  && scopeIsTracked(deviceId, scope);
export const deviceScopedSyncOwns = (deviceId) => scopedSyncOwns(deviceId, deviceSyncScope());
// All three scoped families must be negotiated before abandoning legacy
// warming. Current ownership includes the wire floor and browser-wide lock.
export const lazyViewReadsEnabled = (deviceId) => deviceScopedSyncOwns(deviceId)
  && bridgeCapabilities(deviceId)?.sync?.projectTasks === true
  && bridgeCapabilities(deviceId)?.sync?.task === true;
export const projectScopedSyncOwns = (deviceId, projectId) => scopedSyncOwns(deviceId, projectSyncScope(projectId));

function retire(deviceId) {
  engines.get(deviceId)?.engine.dispose();
  engines.delete(deviceId);
}

// Receipts can change without advancing a task cursor.
const carriesReceipts = (held, scope) => scope.kind === "task" && held.greeting.capabilities.tasks?.commentReads === true;

function createOwner(context, greeting) {
  const owner = runtime, cacheScope = context.cacheScope, bridgeIdentity = context.deviceId;
  let state, requestOpening;
  const active = () => runtime === owner && owner.ownsLock() && context.active()
    && context.cacheScope === cacheScope && context.deviceId === bridgeIdentity && engines.get(bridgeIdentity) === state;
  const captureRequest = () => {
    if (requestOpening?.current()) return requestOpening;
    const accepted = captureDeviceGreeting(context), session = context.session;
    if (!accepted || !session) return null;
    requestOpening = { epoch: accepted.epoch,
      current: () => active() && context.session === session && accepted.current() };
    return requestOpening;
  };
  const entries = new Map();
  const engine = createScopedSyncEngine({ active, captureRequest, onError: (error) => owner.onError?.(error),
    request: (method, params) => owner.request(context.deviceId, method, params, params.scope),
    snapshotOnOpen: (scope) => carriesReceipts(state, scope),
    storeFor: (scope) => scopeStore(context, entries, scope, active),
  });
  state = { context, cacheScope, greeting, engine, entries, active, captureRequest, opening: null, columns: new Map(), bodies: new Map() };
  return state;
}

function scopeStore(context, entries, scope, active) {
  const key = JSON.stringify(scope), entry = entries.get(key);
  return scopeDefinitions[scope.kind].storeFor({ deviceId: context.deviceId, scope,
    projectId: entry?.projectId, queryParams: entry?.queryParams, bridgeIdentity: context.deviceId,
    active: () => active() && entries.get(key) === entry });
}

const projectIdsOf = (entries) => new Set(entries.filter(({ scope }) => scope.kind === "project_tasks")
  .map(({ scope }) => scope.project_id));

function reconcileEntries(held, entries) {
  const next = new Map(entries.map((entry) => [JSON.stringify(entry.scope), entry]));
  for (const [key, entry] of held.entries) if (!next.has(key)) {
    held.engine.untrack(entry.scope);
    held.entries.delete(key);
  }
  const projects = projectIdsOf(entries);
  for (const projectId of held.columns.keys()) if (!projects.has(projectId)) held.columns.delete(projectId);
  for (const [key, entry] of next) {
    if (held.entries.has(key)) continue;
    held.entries.set(key, entry);
    held.engine.track(entry.scope);
    startVisibleScope(held, entry);
  }
}

export function reconcileScopedSyncRuntime() {
  if (!runtime || reconciling) return;
  reconciling = true;
  try {
    reconcileDeviceRegistrations();
    const contexts = browserLockAvailable() && runtime.ownsLock() ? ownedContexts() : [];
    const live = new Set(contexts.map((context) => context.deviceId));
    for (const deviceId of engines.keys()) if (!live.has(deviceId)) retire(deviceId);
    for (const context of contexts) reconcileDevice(context);
  } finally { reconciling = false; }
}

// Device bootstrap is demand in the same bounded registry as mounted scopes.
// A scope evicted by the cap immediately returns its records to legacy reads.
function reconcileDeviceRegistrations() {
  const desired = new Set(liveContexts().filter((context) =>
    supported(bridgeCapabilities(context.deviceId), deviceSyncScope(), context.deviceId)).map((context) => context.deviceId));
  for (const [deviceId, release] of deviceRegistrations) if (!desired.has(deviceId)) {
    deviceRegistrations.delete(deviceId);
    release();
  }
  for (const deviceId of desired) if (!deviceRegistrations.has(deviceId)) {
    deviceRegistrations.set(deviceId, registerScopedSync({ deviceId, scope: deviceSyncScope() }));
  }
}

function ownedContexts() {
  const retained = [...engines.values()].filter((held) => held.active()).map((held) => held.context);
  return [...new Map([...retained, ...liveContexts()].map((context) => [context.deviceId, context])).values()];
}

function reconcileDevice(context) {
  const greeting = captureDeviceGreeting(context);
  let held = engines.get(context.deviceId);
  if (held && (held.context !== context || !held.active())) { retire(context.deviceId); held = null; }
  if (!held) {
    if (!greeting) return;
    held = createOwner(context, greeting);
    engines.set(context.deviceId, held);
  }
  if (greeting) held.greeting = greeting;
  const opening = held.captureRequest(), previous = held.opening;
  if (opening) held.opening = opening;
  reconcileEntries(held, trackedSyncScopes(context.deviceId).filter(({ scope }) => supported(held.greeting.capabilities, scope, context.deviceId)));
  refreshOpening(held, opening, previous);
}

function refreshOpening(held, opening, previous) {
  if (opening && previous && opening !== previous) {
    held.bodies.clear();
    for (const entry of held.entries.values()) {
      startVisibleScope(held, entry);
    }
  }
}

function startVisibleScope(held, entry) {
  const read = Promise.all([held.engine.catchUp(entry.scope), prepareScope(held, entry)]);
  trackVisibleRead(held.context.adapter, read.catch(() => {}));
}

function prepareScope(held, entry) {
  if (entry.scope.kind !== "project_tasks") return refreshBody(held, entry);
  return refreshColumns(held, entry.scope.project_id);
}

const trackedProjectScope = (held, projectId) => [...held.entries.values()]
  .find(({ scope }) => scope.kind === "project_tasks" && scope.project_id === projectId)?.scope;

function refreshColumns(held, projectId, invalidated = false) {
  const token = held.captureRequest();
  if (!token) return Promise.resolve(false);
  const pending = held.columns.get(projectId);
  if (pending?.token === token) {
    // A hint received after dispatch needs a trailing read. Filters and
    // recovery callers sharing the same cut only join that project read.
    if (invalidated && pending.sent) pending.trailing ||= pending.promise.then(() =>
      token.current() && pending.completed && trackedProjectScope(held, projectId) ? refreshColumns(held, projectId) : false);
    return pending.trailing || pending.promise;
  }
  const state = { token, sent: false, trailing: null, completed: false };
  held.columns.set(projectId, state);
  const active = () => token.current() && held.columns.get(projectId) === state;
  state.promise = refreshScopedProjectColumns({ deviceId: held.context.deviceId, projectId, active,
    callRpc: (method, params) => {
      state.sent = true;
      return runtime.request(held.context.deviceId, method, params, trackedProjectScope(held, projectId));
    },
  }).catch(() => false).finally(() => {
    if (held.columns.get(projectId) !== state) return;
    state.completed = true;
    held.columns.delete(projectId);
  });
  return state.promise;
}

function refreshBody(held, entry) {
  if (entry.scope.kind !== "task" || !held.active()) return Promise.resolve(false);
  const token = held.captureRequest();
  if (!token) return Promise.resolve(false);
  const taskId = entry.scope.task_id;
  const pending = held.bodies.get(taskId);
  if (pending) { pending.again = true; return pending.promise; }
  const state = { again: false };
  state.promise = refreshScopedTaskBody({ deviceId: held.context.deviceId, projectId: entry.projectId, taskId,
    active: () => held.active() && token.current() && held.entries.get(JSON.stringify(entry.scope)) === entry,
    callRpc: (method, params, options) => runtime.request(held.context.deviceId, method, params, entry.scope, options),
  }).catch(() => false).finally(() => {
    if (held.bodies.get(taskId) === state) held.bodies.delete(taskId);
    if (state.again && held.active() && token.current()) void refreshBody(held, entry);
  });
  held.bodies.set(taskId, state);
  return state.promise;
}

function cacheMoved(address) {
  if (address.kind !== "tracker-task") return;
  const held = engines.get(address.deviceId);
  if (!held) return;
  for (const entry of held.entries.values()) {
    if (entry.scope.task_id === address.sub && entry.projectId === address.entityId) void refreshBody(held, entry);
  }
}

/** Capture the scopes open now. Future notifications never extend this cut. */
export function captureScopedSync(deviceId) {
  reconcileScopedSyncRuntime();
  const held = engines.get(deviceId);
  if (!held) return Promise.resolve([]);
  const entries = [...held.entries.values()];
  const recovery = Promise.all(entries.map(async (entry) => {
    const result = await held.engine.catchUp(entry.scope);
    if (entry.scope.kind === "task") await prepareTaskBody(held, entry);
    return result;
  }));
  return Promise.all([recovery, refreshProjectColumns(held, entries)]).then(([result]) => result);
}

function refreshProjectColumns(held, entries, invalidated = false) {
  const projects = projectIdsOf(entries);
  return Promise.all([...projects].map((projectId) => refreshColumns(held, projectId, invalidated)));
}

function prepareTaskBody(held, entry) {
  if (held.entries.get(JSON.stringify(entry.scope)) === entry) return refreshBody(held, entry);
}

function wakeOwned(held, predicate, snapshotTasks = []) {
  const entries = [...held.entries.values()].filter(({ scope }) => predicate(scope));
  const snapshot = (scope) => snapshotTasks.includes(scope.task_id) && carriesReceipts(held, scope);
  const recovery = held.engine.wake(predicate, snapshot).then(async (result) => {
    await Promise.all(entries.filter(({ scope }) => scope.kind === "task").map((entry) => prepareTaskBody(held, entry)));
    return result;
  });
  return Promise.all([recovery, refreshProjectColumns(held, entries, true)]).then(([result]) => result);
}

function receiveWake({ deviceId, scopes, snapshotTasks }) {
  reconcileScopedSyncRuntime();
  const held = engines.get(deviceId);
  if (!held) return;
  const keys = new Set(scopes.map((scope) => JSON.stringify(scope)).filter((key) => held.entries.has(key)));
  if (!keys.size) return;
  return wakeOwned(held, (scope) => keys.has(JSON.stringify(scope)), snapshotTasks).catch(() => {});
}

export function wakeScopedSync(deviceId, predicate = () => true, snapshotTasks = []) {
  reconcileScopedSyncRuntime();
  const held = engines.get(deviceId);
  if (held) return wakeOwned(held, predicate, snapshotTasks);
  if (runtime && browserLockAvailable()) {
    const scopes = trackedSyncScopes(deviceId).map((entry) => entry.scope)
      .filter((scope) => supported(bridgeCapabilities(deviceId), scope, deviceId) && predicate(scope));
    if (scopes.length) broadcastScopedSyncWake(deviceId, scopes, snapshotTasks);
  }
  return Promise.resolve([]);
}

export function wakeScopedSyncChanges(deviceId, items) {
  const entries = trackedSyncScopes(deviceId).filter((entry) =>
    items.some((item) => scopeDefinitions[entry.scope.kind]?.namedBy(entry, item)));
  if (!entries.length) return Promise.resolve([]);
  const keys = new Set(entries.map((entry) => JSON.stringify(entry.scope)));
  const truncated = new Set(items.filter((item) => item.tasks?.truncated).map((item) => item.entity_id));
  const snapshotTasks = entries.filter(({ scope, projectId }) => scope.kind === "task" && truncated.has(projectId))
    .map(({ scope }) => scope.task_id);
  return wakeScopedSync(deviceId, (scope) => keys.has(JSON.stringify(scope)), snapshotTasks);
}

export function startScopedSyncRuntime(options) {
  stopScopedSyncRuntime();
  if (!browserLockAvailable()) return;
  runtime = options;
  subscriptions = [subscribeScopedSyncScopes(reconcileScopedSyncRuntime), onDeviceStateChanged(reconcileScopedSyncRuntime),
    onBridgeGreeted(reconcileScopedSyncRuntime), subscribeCache({}, cacheMoved), subscribeScopedSyncWakes(receiveWake)];
  reconcileScopedSyncRuntime();
}

export function stopScopedSyncRuntime() {
  runtime = null;
  for (const unsubscribe of subscriptions) unsubscribe();
  subscriptions = [];
  for (const deviceId of engines.keys()) retire(deviceId);
  for (const release of deviceRegistrations.values()) release();
  deviceRegistrations.clear();
}
