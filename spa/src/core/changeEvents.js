// The subscriptions this client holds, and the pushes that arrive on them.
//
// Surface refreshes do not poll. Every detail surface used to poll on a 1.6–2 s
// interval because nothing told it anything had happened; a bridge that pushes
// tells it, and the client's whole cadence is now the flush arriving. A
// registration that names a poll is refused rather than quietly honoured
// (`watchChanges` below).
//
// What arrives is a subscription flush: a list of items, each naming an entity
// and carrying the bodies of the kinds that subscription asked for. The sync
// layer writes those bodies into the cache, and the views repaint off the
// cache (core/cacheSync.js, core/localCache.js).
//
// # Arming, and the old bridge
//
// Event mode arms only on `push_events: true` in the `session.hello` greeting.
// A bridge that predates push invalidation refuses that method, the greeting
// yields nothing, and this client hears nothing from that machine — which is
// what the ordered pass on every greeting and every reconnect is for.
//
// # One bridge is not the account
//
// Every fact below belongs to ONE machine: whether it pushes, which adapter
// speaks to it, what it is subscribed to, which board revision it has been read
// for. So each of them is held per device and every entry point takes the device
// the answer is about. A watcher says which device it is about at registration
// and carries the predicate `hears(deviceId)` from then on, so nothing asks
// "did this watcher name a device?" at delivery time.
//
// # Subscriptions (wire spec step 1.6)
//
// A bridge that advertises `changes.subscriptions` in its greeting is told
// what each surface wants instead of pushing everything to everyone: a scope
// (one entity, the board, or every entity the board lists), the kinds that
// surface reads, the cadence it wants them at, and whether it is foreground
// work or a cache warm-up. The manager below keeps that desired map per device,
// diffs it against what that session already holds, and issues the subscribe and
// unsubscribe calls — on mount, on unmount, on greet, and on reconnect, where
// the new session holds nothing and the whole map is replayed. A watcher that
// spans devices is subscribed on every bridge that serves subscriptions, under
// the same `subscription_id` on each: the bridge namespaces ids per session.
//
// The events are then routed by entity id to the surfaces showing it. A
// surface that gave an `onChanges` receives the items and does its own key
// comparison; one that did not gets its refresh callback run. Either way the
// safety poll stays behind it.
//
// The board item carries the one key this file compares itself: `state.revision`,
// the counter the bridge bumps on every `note_board`. A flush repeating the
// revision that device's feed already read for is not delivered to the
// board-scoped surfaces — and a reconnect forgets it, because the session that
// follows a gap has to read once whatever the counter says.
//
// # The adapter (wire spec step 2.5)
//
// Every greeting also selects the API adapter for the bridge that answered it
// (`selectAdapter`, core/bridgeApi) and installs it — on that device's session,
// through the caller's `install`, and here for `bridgeCapabilities(deviceId)`.
// A reconnect onto another bridge version therefore re-selects, and a surface
// asks the capabilities, never the version string. A bridge no adapter here
// speaks to installs nothing and arms nothing: that machine answers nothing,
// and nothing below is asked to guess at a shape.

import { applyCommentReads, rememberCommentReadSupport } from "./commentReadCache.js";
import { pageVisible } from "./visibility.js";
import { recordConnectionDiagnostic } from "./connectionDiagnostics.js";
import { greetingVersion, PRE_ALPHA_API_VERSION, selectAdapter, SPA_API_RANGE } from "./bridgeApi/index.js";
import { rememberBridgeUpdateStatus } from "./bridgeUpdates.js";
import { modelsChangedOn } from "./modelCatalog.js";
import { harnessesChangedOn } from "./harnessInventoryEvents.js";
import { secretsChangedOn } from "./secretMetadataEvents.js";
import { webhooksChangedOn } from "./webhookEvents.js";
import { projectLibraryChangedOn } from "./projectPages/events.js";
import { rememberWebhookSupport } from "./webhookCache.js";
import { rememberAlertSupport } from "./alertCache.js";
import { alertsChangedOn } from "./alertEvents.js";
import { iconsChangedOn } from "./iconEvents.js";
import { secretManagementSupport, supportsManagementCoverage } from "./secretManagementSupport.js";
import { rememberNeedsYouRule } from "./needsYouRule.js";
import { rememberBranchDelete } from "./branchDeleteSupport.js";
import { NO_REVIEW_SUPPORT, rememberReviewSupport } from "./taskReviewSupport.js";
import { rememberConversationResetSupport } from "./conversationReset.js";
import { rememberAgentLineageSupport } from "./agentLineageSupport.js";
import { rememberTaskChecklistSupport } from "./taskChecklistSupport.js";
import { rememberTaskWaitingOnSupport } from "./taskWaitingOnSupport.js";
import { rememberSubtaskSupport } from "./taskSubtaskSupport.js";
import { invalidateTaskWaitingOnBlocks } from "./taskWaitingOnCache.js";
import { rememberSourceEditSupport } from "./sourceEditSupport.js";
import { rememberProjectAgentsSupport } from "./projectAgentsCache.js";
import { rememberProjectFilesSupport } from "./projectFilesSupport.js";
import { rememberProjectTerminalSupport } from "./projectTerminalSupport.js";
import { rememberProjectChangesSupport } from "./projectChangesSupport.js";
import { rememberFileUploadSupport } from "./fileUploadSupport.js";
import { rememberWorkspaceLockSupport } from "./workspaceLockSupport.js";
import { rememberDeviceMethodSupport } from "./deviceMethodSupport.js";
import { rememberWorkspaceSizeSupport } from "./workspaceSizeSupport.js";
import { rememberCompactionSupport } from "./compactionSupport.js";
import { rememberEnvironmentSupport } from "./environmentSupport.js";
import { invalidateCompactionCaches } from "./compactionCache.js";
import { dispatchWriteConfirmation } from "./writeOperationRuntime.js";

/** The wire API majors this build of the SPA speaks, declared in every
 *  greeting so `bridge.stats` can count who is still on which. */
export { SPA_API_RANGE };

/** What no adapter claims: every capability off. What a surface reads before
 *  a greeting, and about a bridge nobody here speaks to. */
const NO_CAPABILITIES = Object.freeze({
  connections: Object.freeze({ setup: false }),
  writes: Object.freeze({ epoch: false, ackConfirmMethods: Object.freeze([]) }),
  changes: Object.freeze({ subscriptions: false, filesHints: false, kinds: Object.freeze([]), projectSources: false }),
  git: Object.freeze({ projectSources: false }),
  term: Object.freeze({ projectSources: false }),
  fs: Object.freeze({ treePaged: false, projectSources: false, projectSourcePath: false, uploads: false, largeUploads: false, createDirectory: false, createFile: false }),
  requests: Object.freeze({ priority: false }),
  rtc: Object.freeze({ clientLanCache: false }),
  errors: Object.freeze({ codes: false }),
  diffs: Object.freeze({ perFile: false }),
  bodies: Object.freeze({ pages: false, mediaRawPages: false }),
  reviews: NO_REVIEW_SUPPORT,
  tasks: Object.freeze({
    timelinePaged: false, commentReads: false,
    attachments: false, watching: false, context: false, doneSinceLeft: false, commentUserNotifies: false, asks: false,
    listPaged: false, bodyPrecondition: false, secretAttachments: false, waitingOn: false, assignProjectAgent: false,
  }),
  compaction: Object.freeze({ harnessThresholds: false, harnessDefault: false }),
  secrets: Object.freeze({ attachments: false, sealedUpload: false, metadataEvents: false, environmentScope: false, management: false }),
  conversations: Object.freeze({ settings: false, reset: false }),
  github: Object.freeze({ repos: false }),
  messages: Object.freeze({ context: false }),
  threads: Object.freeze({ postOperations: false, attachmentChunks: false, leanActivity: false, dismissFailed: false, userMessages: false, replies: false }),
  branches: Object.freeze({ finishDelete: false }),
  push: Object.freeze({ registerKey: false, revokeKey: false }),
  inbox: Object.freeze({ pin: false, messageFacts: false }),
  agents: Object.freeze({ createdBy: false, projectWorkers: false, projectWorkerSurfaces: false, rename: false }),
  projects: Object.freeze({ updateSource: false, syncBase: false, syncBasePath: false }),
  environments: Object.freeze({ list: false, createProject: false, projectOnly: false, create: false, addedSources: false, archive: false, projectRename: false, environmentRename: false, secrets: false, deleteEnvironment: false, deleteProject: false, deletePreview: false }),
  workspaces: Object.freeze({ measureSizes: false, setLocked: false, setAutoSuspend: false, suspends: false }),
  icons: Object.freeze({ v1: false }),
  webhooks: Object.freeze({ v1: false }),
  alerts: Object.freeze({ v1: false, snooze: false }),
  rift: Object.freeze({ install: false }),
});

// Event mode is a fact about one bridge, so it is held per device: one machine
// pushing says nothing about another that predates push invalidation.
const armed = new Map(); // deviceId → whether that bridge pushes
const bridges = new Map(); // deviceId → what that greeted bridge holds
const watchers = new Set();
const modeListeners = new Set();
let visibilityWired = false;
let watcherSeq = 0;

/** An id as this module keys it: text, with "nothing named" reading as "". */
const idText = (value) => (value === null || value === undefined ? "" : String(value));

/** A caller that named no device at all: a surface that spans them, a reconnect
 *  that wakes everything, a test. Asked in this one place. */
const spansDevices = (deviceId) => deviceId === null || deviceId === undefined;

/** A device id as this module keys it. A caller with no device to name is the
 *  unnamed one. */
const deviceKeyOf = idText;

/** Everything one greeted bridge holds: the session it was greeted on, the
 *  adapter that speaks to it, what it is subscribed to and how far its board
 *  has been read. Nothing here is the account's. */
function newBridgeState(deviceId) {
  return {
    deviceId,
    call: null,
    adapter: null,
    apiVersion: PRE_ALPHA_API_VERSION,
    subscriptions: false, // whether this session is serving the contract
    live: new Map(), // subscription_id → the spec this bridge is holding
    refused: new Map(), // subscription_id → this opening's definitive refusal
    invalidSpecs: new Map(), // spec without an id → reduced kinds, or null if unusable
    refusalRetries: new Map(),
    deferred: new Set(),
    http: false,
    boardRevision: null, // the newest revision this device's feed has read for
    chain: Promise.resolve(),
    queued: false,
  };
}

/** What this device's bridge holds, or null when it has never been greeted. */
const bridgeFor = (deviceId) => bridges.get(deviceKeyOf(deviceId)) || null;

/** The same, created on first sight — only a greeting may call this. */
function bridgeState(deviceId) {
  const device = deviceKeyOf(deviceId);
  const held = bridges.get(device) || newBridgeState(device);
  bridges.set(device, held);
  return held;
}

/** Read one bridge's greeting. Returns whether event mode armed for it. */
export function armChangeEvents(greeting, deviceId = null) {
  const device = deviceKeyOf(deviceId);
  const nowArmed = Boolean(greeting && greeting.push_events === true);
  if (armed.get(device) === nowArmed) return nowArmed;
  armed.set(device, nowArmed);
  return nowArmed;
}

/** Retire a device: what it pushed is nobody's cadence any more, and what it
 *  was holding subscriptions for went with its session. */
export function disarmChangeEvents(deviceId) {
  const device = deviceKeyOf(deviceId);
  const state = bridges.get(device);
  if (state) {
    state.call = null;
    clearSubscriptionState(state);
    setSubscriptionsMode(state, false);
    bridges.delete(device);
  }
  armed.delete(device);
}

/** Release the ended opening's live and pending watches while retaining the
 *  device's invalid specs for the next greeting. */
export function endSubscriptionOpening(deviceId, call) {
  const state = bridgeFor(deviceId);
  if (!state || state.call !== call) return;
  state.call = null;
  clearSubscriptionState(state);
}

/** Whether pushes can be expected. For one device, that device's bridge; for a
 *  surface that spans devices, only when every bridge it could hear from
 *  pushes — one polling device is a device nothing would announce. */
export function changeEventsArmed(deviceId = null) {
  if (spansDevices(deviceId)) return armed.size > 0 && [...armed.values()].every(Boolean);
  return armedFor(deviceId);
}

/** One bridge's mode, with no spanning rule over it: what an event arriving
 *  from that device is measured against. */
const armedFor = (deviceId) => armed.get(deviceKeyOf(deviceId)) === true;

/** The `api_version` this device's last greeting reported — `0.0.0` for a bridge
 *  that reported none, refused the greeting, or has never been greeted.
 *
 *  Diagnostics and version GATES only — a surface asking "can this bridge do X"
 *  asks `bridgeCapabilities(deviceId)`, which interprets the greeting names and
 *  legacy versions in one place (`bridgeApi/v1` `capabilitiesOf`). */
export function bridgeApiVersion(deviceId = null) {
  return bridgeFor(deviceId)?.apiVersion || PRE_ALPHA_API_VERSION;
}

/** The adapter this device's last greeting installed, or null. */
export function bridgeAdapter(deviceId = null) {
  return bridgeFor(deviceId)?.adapter || null;
}

/** What this device's bridge can do, off its installed adapter: every flag off
 *  before a greeting, for an unknown device, and for a bridge no adapter here
 *  claims. */
export function bridgeCapabilities(deviceId = null) {
  return bridgeFor(deviceId)?.adapter?.capabilities || NO_CAPABILITIES;
}

/** Forget every watcher and every bridge. Tests, and a client that lost its
 *  sessions. */
export function resetChangeEvents() {
  watchers.clear();
  armed.clear();
  for (const state of [...bridges.values()]) {
    state.call = null;
    clearSubscriptionState(state);
    setSubscriptionsMode(state, false);
  }
  bridges.clear();
}

/** The ids a watcher stands for right now. Read at delivery, never at mount:
 *  a surface whose entity resolves late (a branch view learns its run id from
 *  the first read) must be asked about the entity it is showing now. */
function entityIdsOf(watcher) {
  const named = typeof watcher.entity === "function" ? watcher.entity() : watcher.entity;
  const list = Array.isArray(named) ? named : [named];
  return list.map(idText).filter(Boolean);
}

/** The predicate a watcher is registered with: the whole of "does this surface
 *  hear that device?", asked once per delivery and never re-derived. */
const hearsFor = (deviceId) =>
  spansDevices(deviceId) ? () => true : (device) => deviceKeyOf(device) === deviceKeyOf(deviceId);

/** Whether this device's session speaks subscriptions. What the cache layer asks
 *  before it decides between the background tier and its 60 s loop. */
export function subscriptionsActive(deviceId = null) {
  return bridgeFor(deviceId)?.subscriptions === true;
}

/** Hear about a device's contract flipping — a reconnect onto a bridge that
 *  serves no subscriptions drops them, and whoever timed itself off
 *  subscriptions must re-time. Called with `(deviceId, active)`. */
export function onSubscriptionsChange(fn) {
  modeListeners.add(fn);
  return () => modeListeners.delete(fn);
}

function setSubscriptionsMode(state, active) {
  if (state.subscriptions === active) return;
  state.subscriptions = active;
  [...modeListeners].forEach((listener) => listener(state.deviceId, active));
}

/** One subscription per scope a watcher stands for: an entity-scoped surface
 *  showing two ids wants two, and the ids are read now, not at mount. */
function projectSourceScopeOf(watcher) {
  const scope = typeof watcher.scope === "function" ? watcher.scope() : watcher.scope;
  if (scope?.kind !== "project_source") return null;
  const fields = ["project_id", "source_id", "source_path"];
  if (!fields.every((field) => typeof scope[field] === "string" && scope[field].length)) return null;
  if (watcher.legacyBoardFallback && !bridgeCapabilities(watcher.deviceId).changes.projectSources) return null;
  return { kind: "project_source", ...Object.fromEntries(fields.map((field) => [field, scope[field]])) };
}

const watchesBoard = (watcher) => watcher.boardScoped
  || (watcher.legacyBoardFallback && !projectSourceScopeOf(watcher));

function scopesOf(watcher) {
  if (watcher.scope?.kind === "environment") return [{ id: watcher.id, scope: watcher.scope }];
  const source = projectSourceScopeOf(watcher);
  if (source) return [{ id: watcher.id, scope: source }];
  if (watcher.scope === "all") return [{ id: watcher.id, scope: { kind: "all" } }];
  if (watchesBoard(watcher)) return [{ id: watcher.id, scope: { kind: "board" } }];
  if (watcher.id === MOUNTED_THREAD_SUBSCRIPTION) {
    return entityIdsOf(watcher).slice(0, 1).map((id) => ({ id: watcher.id, scope: { kind: "entity", id } }));
  }
  return entityIdsOf(watcher).map((entityId) => ({
    id: `${watcher.id}:${entityId}`,
    scope: { kind: "entity", id: entityId },
  }));
}

/** Board scope carries feed-level state only. A surface that watches the board
 *  and reads git as well is trimmed here rather than refused there. */
function kindsFor(watcher, scope) {
  if (scope.kind === "board") return watcher.kinds.filter((kind) => kind === "state");
  if (watcher.legacyBoardFallback) return watcher.kinds.filter((kind) => kind === "git");
  return watcher.kinds;
}

function specsOf(watcher) {
  if (!watcher.kinds.length) return [];
  return scopesOf(watcher).flatMap(({ id, scope }) => {
    const kinds = kindsFor(watcher, scope);
    if (!kinds.length) return [];
    return [{ subscription_id: id, scope, kinds, mode: watcher.mode, priority: watcher.priority }];
  });
}

/** Everything the surfaces listening to this device want, right now. */
const COMPACTION_SUBSCRIPTION = "compaction-observations";
const MOUNTED_THREAD_SUBSCRIPTION = "s-thread";
// Older HTTP bridges count the mounted thread against the eight-slot limit.
const HTTP_ORDINARY_SLOTS = 7;

function desiredSubscriptions(deviceId) {
  const desired = new Map();
  if (bridgeCapabilities(deviceId).compaction.harnessThresholds) desired.set(COMPACTION_SUBSCRIPTION, {
    spec: {
      subscription_id: COMPACTION_SUBSCRIPTION, scope: { kind: "all" }, kinds: ["compaction.changed"],
      mode: "realtime", priority: "background",
    },
  });
  for (const watcher of watchers) {
    if (!watcher.hears(deviceId) || watcher.enabled?.() === false) continue;
    if (projectSourceScopeOf(watcher) && !bridgeCapabilities(deviceId).changes.projectSources) continue;
    for (const spec of specsOf(watcher)) desired.set(spec.subscription_id, { spec, watcher });
  }
  return desired;
}

function subscriptionOrder({ spec, watcher }) {
  if (spec.subscription_id === MOUNTED_THREAD_SUBSCRIPTION) return 0;
  if (CORE_WATCHES.includes(spec.subscription_id)) return 1;
  if (!watcher?.optional) return 2;
  return spec.priority === "foreground" ? 3 : 4;
}

function admittedSubscriptions(state, desired) {
  if (!state.http) return desired;
  const entries = [...desired].sort(([, a], [, b]) => subscriptionOrder(a) - subscriptionOrder(b));
  const size = HTTP_ORDINARY_SLOTS + Number(desired.has(MOUNTED_THREAD_SUBSCRIPTION));
  return new Map(entries.slice(0, size));
}

/// How one subscription call ended, which is three things and not two.
///
/// DONE and REFUSED are both answers from the session that asked: the bridge
/// took the spec, or it would not. STALE is not an answer at all — the session
/// was replaced while the call was in flight, so whatever came back is about a
/// bridge this device is no longer on.
const CALL_DONE = "done";
const CALL_REFUSED = "refused";
const CALL_STALE = "stale";

/// The code a refusal named, under whichever name it arrived under: the wire's
/// `error_code` from a 1.1+ bridge, `code` once an adapter has made it an
/// ApiError, and "unknown" for a refusal that named none.
const refusalCode = (thrown) => thrown?.code || thrown?.error_code || "unknown";
/// A transient refusal leaves the subscription pending on this opening and
/// retries it on its own timer: `busy`, `unavailable`, other refusals marked
/// retryable, and an HTTPS timeout or uncoded request failure.
const keepsSubscriptionPending = (state, refusal) => {
  const code = refusalCode(refusal);
  const incompleteHttpRequest = state.http && (code === "timeout" || code === "unknown");
  return code !== "invalid_params"
    && (code === "busy" || code === "unavailable" || refusal?.retryable === true || incompleteHttpRequest);
};

/// A refused subscribe, on the record.
///
/// This is the failure that is invisible from the inside: the client asks, the
/// bridge says no, and the page simply never hears anything again. It goes in
/// the connection diagnostic history (core/connectionDiagnostics.js) so the
/// next one is readable in Settings → Diagnostics rather than only in a console
/// nobody has open — which on the phone where this was reported is no console
/// at all. Record the kind of scope and requested kinds without its path or
/// identifiers.
function noteRefusedSubscription(state, method, params, thrown) {
  if (method !== "changes.subscribe") return;
  const code = refusalCode(thrown);
  const id = params.subscription_id;
  if (keepsSubscriptionPending(state, thrown) && typeof state.refusalRetries.get(id)?.wire === "string") return;
  recordConnectionDiagnostic(`${state.deviceId}:subscriptions`, "subscription", {
    state: "refused",
    subscription: id.split(":")[0],
    code,
    scope: params.scope.kind,
    kinds: [...params.kinds],
  });
}

/** One subscription call: which of the three ways it ended, and the refusal
 *  when it was one. */
async function askBridge(state, method, params) {
  const call = state.call;
  const current = state.current;
  const ownsReply = () => state.call === call && state.current === current && current();
  try {
    await call(method, params);
  } catch (thrown) {
    if (!ownsReply()) return { outcome: CALL_STALE };
    noteRefusedSubscription(state, method, params, thrown);
    return { outcome: CALL_REFUSED, refusal: thrown };
  }
  return { outcome: ownsReply() ? CALL_DONE : CALL_STALE };
}

/// The kinds a refused subscribe named as unknown to its bridge
/// (`details.kinds`, announced as `changes.refusedKinds`). An older bridge
/// names none, and its refusal stays the whole spec's.
function refusedKinds(refusal) {
  const kinds = refusal?.details?.kinds;
  return Array.isArray(kinds) ? kinds.filter((kind) => typeof kind === "string") : [];
}

/// The spec a refusal leaves worth asking for: every kind it asked for but the
/// ones the bridge named. Null when the refusal named none of them, or all of
/// them — then there is nothing different to ask for.
function withoutRefusedKinds(spec, refusal) {
  const refused = refusedKinds(refusal);
  const kinds = spec.kinds.filter((kind) => !refused.includes(kind));
  return kinds.length && kinds.length < spec.kinds.length ? { ...spec, kinds } : null;
}

// A pane may re-register under another subscription ID on the next greeting.
// Kind order and duplicate kinds do not change what the bridge validates.
function subscriptionSpecKey({ scope, kinds, mode, priority }) {
  return JSON.stringify([scope, [...new Set(kinds)].sort(), mode, priority]);
}

const INVALID_SUBSCRIPTION_LIMIT = 256;

function rememberInvalidSpec(state, spec, reduced) {
  const key = subscriptionSpecKey(spec);
  state.invalidSpecs.delete(key);
  state.invalidSpecs.set(key, reduced?.kinds ?? null);
  if (state.invalidSpecs.size > INVALID_SUBSCRIPTION_LIMIT) {
    state.invalidSpecs.delete(state.invalidSpecs.keys().next().value);
  }
}

function subscriptionCandidate(state, spec) {
  const kinds = state.invalidSpecs.get(subscriptionSpecKey(spec));
  if (kinds === undefined) return spec;
  if (kinds === null) return null;
  const reduced = { ...spec, kinds };
  return state.invalidSpecs.has(subscriptionSpecKey(reduced)) ? null : reduced;
}

const invalidSubscription = ({ outcome, refusal }) =>
  outcome === CALL_REFUSED && refusalCode(refusal) === "invalid_params";

/// Retry once with a different spec when the bridge names unsupported kinds.
/// Remember both requests if both are invalid, across openings on this device.
async function subscribeSpec(state, spec) {
  const candidate = subscriptionCandidate(state, spec);
  const asked = await askBridge(state, "changes.subscribe", candidate);
  if (!invalidSubscription(asked)) return asked;
  const reduced = candidate === spec ? withoutRefusedKinds(candidate, asked.refusal) : null;
  rememberInvalidSpec(state, candidate, reduced);
  if (!reduced || !subscriptionCandidate(state, spec)) return asked;
  const retried = await askBridge(state, "changes.subscribe", reduced);
  if (invalidSubscription(retried)) rememberInvalidSpec(state, reduced, null);
  return retried;
}

function clearSubscriptionState(state) {
  state.live.clear();
  state.refused.clear();
  for (const id of state.refusalRetries.keys()) clearRefusalRetry(state, id);
  state.deferred.clear();
}

const INITIAL_SUBSCRIPTION_RETRY_MS = 500;
const SUBSCRIPTION_RETRY_CEILING_MS = 10_000;
const SUBSCRIPTION_RETRY_JITTER = 0.2;

function clearRefusalRetry(state, id) {
  const episode = state.refusalRetries.get(id);
  clearTimeout(episode?.timer);
  state.refusalRetries.delete(id);
  return episode;
}

function shouldRetrySubscription(state, id, wire) {
  const episode = state.refusalRetries.get(id);
  return episode?.wire !== wire || episode.retryAt <= performance.now();
}

/// The wait before retry `failures` of one episode: doubling from 500 ms to a
/// ten-second ceiling, spread ±20% so clients refused together retry apart.
function subscriptionRetryDelay(failures) {
  const base = Math.min(SUBSCRIPTION_RETRY_CEILING_MS, INITIAL_SUBSCRIPTION_RETRY_MS * 2 ** (failures - 1));
  const spread = 1 + SUBSCRIPTION_RETRY_JITTER * (Math.random() * 2 - 1);
  return Math.min(SUBSCRIPTION_RETRY_CEILING_MS, Math.round(base * spread));
}

// Every transient refusal arms one timer for its id. A quiet opening may never
// push again, so no retry waits on a push; the timer alone owns the next ask.
function rememberRefusalRetry(state, id, wire) {
  const previous = clearRefusalRetry(state, id);
  const failures = previous?.wire === wire ? previous.failures + 1 : 1;
  const episode = { wire, failures, retryAt: Infinity };
  episode.timer = setTimeout(() => {
    episode.retryAt = 0;
    scheduleSync(state.deviceId);
  }, subscriptionRetryDelay(failures));
  state.refusalRetries.set(id, episode);
}

function releaseSubscription(state, id) {
  state.live.delete(id);
  clearRefusalRetry(state, id);
  for (const episode of state.refusalRetries.values()) episode.retryAt = 0;
}

async function dropStale(state, desired) {
  for (const id of [...state.live.keys()]) {
    if (desired.has(id) || !shouldRetrySubscription(state, id, null)) continue;
    const { outcome, refusal } = await askBridge(state, "changes.unsubscribe", { subscription_id: id });
    if (outcome === CALL_STALE) return false;
    if (outcome === CALL_DONE) releaseSubscription(state, id);
    else if (keepsSubscriptionPending(state, refusal)) rememberRefusalRetry(state, id, null);
  }
  return true;
}

function canAddSubscription(state, id) {
  if (!state.http || id === MOUNTED_THREAD_SUBSCRIPTION || state.live.has(id)) return true;
  return state.live.size - Number(state.live.has(MOUNTED_THREAD_SUBSCRIPTION)) < HTTP_ORDINARY_SLOTS;
}

function confirmSubscription(state, id, wire, watcher) {
  const uncertain = state.http && state.live.get(id) === null;
  state.live.set(id, wire);
  const retried = clearRefusalRetry(state, id)?.wire === wire;
  const deferred = state.deferred.delete(id);
  notifySubscriptionRefusal(state, id, watcher, null);
  announceHeld(state.deviceId, id);
  if (watcher?.catchUpOnHold || uncertain || retried || deferred) refreshCoveredWatcher(state, id, wire, watcher);
}

function settleSubscription(state, id, wire, watcher, { outcome, refusal }) {
  if (outcome === CALL_DONE) return confirmSubscription(state, id, wire, watcher);
  // A timed-out subscribe might have installed the id or replaced its spec.
  // Keep the slot, and require a fresh acknowledgment of HTTPS coverage.
  if (refusal?.uncertain && (state.http || !state.live.has(id))) state.live.set(id, null);
  if (keepsSubscriptionPending(state, refusal)) {
    rememberRefusalRetry(state, id, wire);
    return;
  }
  clearRefusalRetry(state, id);
  const code = refusalCode(refusal);
  if (code === "unknown") return notifySubscriptionRefusal(state, id, watcher, code);
  state.refused.set(id, { wire, code });
  // Recompute admission so another watcher can use this slot.
  scheduleSync(state.deviceId);
}

function confirmedWatcher(state, id, wire, watcher) {
  if (id !== MOUNTED_THREAD_SUBSCRIPTION) return watchers.has(watcher) ? watcher : null;
  // The reader can leave and return to this entity while admission is held.
  // The current registration inherits the ACK when the wire scope is identical.
  const wanted = desiredSubscriptions(state.deviceId).get(id);
  return wanted && JSON.stringify(wanted.spec) === wire ? wanted.watcher : null;
}

function refreshCoveredWatcher(state, id, wire, watcher) {
  const call = state.call;
  void Promise.resolve().then(() => {
    if (state.call !== call || !state.current()) return;
    const current = confirmedWatcher(state, id, wire, watcher);
    if (!current) return;
    return current.catchUp ? current.catchUp() : deliver(current);
  }).catch((error) => console.warn("Subscription catch-up failed:", error));
}

async function addSubscription(state, id, { spec, watcher }) {
  const wire = JSON.stringify(spec);
  if (state.live.get(id) === wire) {
    clearRefusalRetry(state, id);
    return true;
  }
  if (subscriptionRefusal(state, id, spec) || !shouldRetrySubscription(state, id, wire)) return true;
  if (!canAddSubscription(state, id)) {
    state.deferred.add(id);
    return true;
  }
  const result = await subscribeSpec(state, spec);
  if (result.outcome === CALL_STALE) return false;
  settleSubscription(state, id, wire, watcher, result);
  return true;
}

const heldListeners = new Set();

/** Hear every subscription a bridge has just taken on — a subscribe or an
 *  upsert it answered. It records changes from that answer on and not before,
 *  so a read asked earlier than it can have missed some (core/cacheSync.js).
 *  Answers the way to stop hearing. */
export function onSubscriptionHeld(listener) {
  heldListeners.add(listener);
  return () => heldListeners.delete(listener);
}

function announceHeld(deviceId, subscriptionId) {
  if (subscriptionId === COMPACTION_SUBSCRIPTION) refreshCompactionOn(deviceId, { scope: "device", owner_id: null });
  for (const listener of [...heldListeners]) {
    try {
      listener(deviceId, subscriptionId);
    } catch (error) {
      console.warn("a subscription listener threw:", error);
    }
  }
}

function subscriptionRefusal(state, id, spec) {
  if (!subscriptionCandidate(state, spec)) return "invalid_params";
  const refused = state.refused.get(id);
  return refused?.wire === JSON.stringify(spec) ? refused.code : null;
}

function notifySubscriptionRefusal(state, id, watcher, code) {
  if (!watcher?.onSubscriptionRefused || !watchers.has(watcher)) return;
  try {
    watcher.onSubscriptionRefused(code, { deviceId: state.deviceId, subscriptionId: id });
  } catch (error) {
    console.warn("a subscription listener threw:", error);
  }
}

function eligibleSubscriptions(state) {
  const desired = desiredSubscriptions(state.deviceId);
  for (const id of state.refused.keys()) if (!desired.has(id)) state.refused.delete(id);
  for (const [id, { spec, watcher }] of desired) {
    const code = subscriptionRefusal(state, id, spec);
    if (!code) continue;
    notifySubscriptionRefusal(state, id, watcher, code);
    desired.delete(id);
  }
  return desired;
}

/** The diff for one device: what its bridge holds and nobody wants goes, what is
 *  wanted and not held (or held at another cadence) is upserted. A spec that has
 *  not moved costs nothing. */
function updateDeferredCoverage(state, desired, admitted) {
  for (const id of state.deferred) if (!desired.has(id)) state.deferred.delete(id);
  for (const id of state.refusalRetries.keys()) if (!desired.has(id) && !state.live.has(id)) clearRefusalRetry(state, id);
  for (const id of desired.keys()) if (!admitted.has(id)) state.deferred.add(id);
}

async function syncSubscriptions(state) {
  if (!state.subscriptions || !state.call || !state.current()) return;
  const desired = eligibleSubscriptions(state);
  const admitted = admittedSubscriptions(state, desired);
  updateDeferredCoverage(state, desired, admitted);
  const mounted = admitted.get(MOUNTED_THREAD_SUBSCRIPTION);
  if (mounted && !await addSubscription(state, MOUNTED_THREAD_SUBSCRIPTION, mounted)) return;
  if (!await dropStale(state, admitted)) return;
  // A pending mounted thread can retry if the unsubscribe freed a slot.
  if (!state.refusalRetries.has(MOUNTED_THREAD_SUBSCRIPTION)) admitted.delete(MOUNTED_THREAD_SUBSCRIPTION);
  await addAdmitted(state, admitted);
}

// These independent all-scope subscriptions can share one round trip.
// A refused unsubscribe could still occupy a needed HTTP slot. In that
// case count slots after each answer as usual.
const CORE_WATCHES = ["s-inbox", "s-background"];
function canPairWatches(state, admitted) {
  return CORE_WATCHES.every((id) => admitted.has(id))
    && (!state.http || [...state.live.keys()].every((id) => admitted.has(id) || id === MOUNTED_THREAD_SUBSCRIPTION));
}

async function addAdmitted(state, admitted) {
  const together = canPairWatches(state, admitted);
  for (const [id, entry] of admitted) {
    if (together && CORE_WATCHES.includes(id)) {
      const answers = await Promise.all(CORE_WATCHES.map((key) => addSubscription(state, key, admitted.get(key))));
      if (answers.includes(false)) return;
      for (const key of CORE_WATCHES) admitted.delete(key);
    } else if (!await addSubscription(state, id, entry)) return;
  }
}

/** Queue one diff for one device behind whatever is already running for it.
 *  Mount, unmount, greet, every delivery and every safety tick schedule one: a
 *  surface whose entity id resolved late is subscribed on the first of those. */
function scheduleSync(deviceId) {
  const state = bridgeFor(deviceId);
  if (!state || !state.subscriptions || !state.call || state.queued) return;
  state.queued = true;
  state.chain = state.chain.then(() => {
    state.queued = false;
    return syncSubscriptions(state);
  });
}

/** Every bridge this watcher is heard by owes a diff: a watcher naming a device
 *  moves that one, and one that spans devices moves them all. */
function scheduleSyncHeardBy(watcher) {
  for (const state of [...bridges.values()]) {
    if (watcher.hears(state.deviceId)) scheduleSync(state.deviceId);
  }
}

const pendingChains = () => [...bridges.values()].map((state) => state.chain);
const sameChains = (before, after) => before.length === after.length && before.every((chain, index) => chain === after[index]);

/** Resolves when nothing more is owed to any bridge. */
export async function subscriptionsSettled() {
  let before;
  do {
    before = pendingChains();
    await Promise.all(before);
  } while (!sameChains(before, pendingChains()));
}

/** Resolves when one device's bridge has answered everything asked of it so
 *  far — what a pass with something cached waits on before it reads, so a
 *  change after the read is one the bridge pushes (#142). At once for a device
 *  that was never greeted. */
export async function subscriptionsSettledFor(deviceId) {
  const state = bridgeFor(deviceId);
  let settled = null;
  while (state && settled !== state.chain) {
    settled = state.chain;
    await settled;
  }
}

/** Run a watcher's refresh for an event, under the same visibility gate its
 *  poll runs under. A hidden tab notes that it owes a refetch instead. */
function deliver(watcher) {
  if (watcher.pausesWhileHidden && !pageVisible()) {
    watcher.missed = true;
    return;
  }
  watcher.missed = false;
  watcher.refresh();
}

/** Coming back to a tab that was told about changes it could not act on while
 *  it was away. */
function onVisibilityChange() {
  if (!pageVisible()) return;
  [...watchers].forEach((watcher) => {
    if (!watcher.missed) return;
    watcher.missed = false;
    watcher.refresh();
  });
}

/** What a registration leaves unsaid. Held here rather than as destructuring
 *  defaults so `watchChanges` stays inside the complexity gate. */
const WATCHER_DEFAULTS = {
  entity: null,
  deviceId: null,
  pausesWhileHidden: true,
  kinds: [],
  mode: "realtime",
  priority: "foreground",
  scope: null,
  onChanges: null,
};

/** What a registration may no longer say. A surface naming one of these is a
 *  surface with a poll in it, and the point of this module now is that there
 *  are none: honouring them quietly would put one back without anybody
 *  reading a line of this file. */
const RETIRED_OPTIONS = ["intervalMs", "keepPolling", "catchUpOnVisible"];

function refuseRetiredOptions(registration) {
  const named = RETIRED_OPTIONS.filter((option) => option in registration);
  if (named.length) throw new TypeError(`watchChanges does not poll: remove ${named.join(", ")}`);
}

function withDefaults(registration, defaults) {
  const spec = { ...defaults };
  for (const [key, value] of Object.entries(registration)) {
    if (value !== undefined) spec[key] = value;
  }
  return spec;
}

/**
 * Subscribe a surface to what its machine pushes.
 *
 * `refresh` is what the surface does when it hears that something it is
 * showing moved. `entity` names what that is (a string, or a function
 * returning a string or a list); leaving it out makes the surface
 * board-scoped — it is the feed. `deviceId` names the machine the surface is
 * about; leaving it out makes the surface one that spans every device.
 *
 * `kinds` names what the surface reads — any of `state`, `thread`, `git`,
 * `files`, `terminals`, `tasks` — as an array or a getter when the list
 * depends on the current session's advertised capabilities. A surface
 * that names none asks for no subscription and hears whatever arrives. `mode`
 * is `"realtime"` for a mounted surface or `{ batch_ms: N }` for a background
 * tier, `priority` orders the flush and the pulls it causes, and `scope: "all"`
 * is the background tier's whole-board watch. A project source names `scope`
 * as `{kind: "project_source", project_id, source_id, source_path}` or a getter
 * returning it; subscriptions and delivery require the current greeting's
 * `changes.projectSources`. Its `legacyBoardFallback` keeps a board/state
 * watch when that device cannot subscribe to project sources; source-capable
 * sessions retain Git-only coverage under the exact source/location.
 * `onChanges(items)` receives the
 * items for the entities this surface stands for; without one, an item runs
 * `refresh` instead.
 * `captureCoverage` gives onChanges a second argument, a guard for this
 * delivery's currently held subscription and opening.
 * `catchUp` can read the affected cache records when coverage resumes.
 * `optional` marks subscriptions that give way first on bounded HTTPS openings.
 * `onSubscriptionRefused(code, { deviceId, subscriptionId })` reports a
 * settled refusal, or null when held. It may repeat on later diffs.
 *
 * `pausesWhileHidden: false` is for a surface that keeps up while the tab is
 * away; by default a hidden tab notes what it missed and acts on it when the
 * reader comes back.
 *
 * There is no cadence to name: a registration that names one is refused.
 *
 * Returns `{ dispose }`.
 */
export function watchChanges(registration) {
  refuseRetiredOptions(registration);
  const spec = withDefaults(registration, WATCHER_DEFAULTS);
  const watcher = {
    id: `sub-${++watcherSeq}`,
    ...spec,
    get kinds() { return typeof spec.kinds === "function" ? spec.kinds() : spec.kinds; },
    // Whose events this surface is about, decided once, here: a surface that
    // named a device hears that device, and one that named none spans them all.
    hears: hearsFor(spec.deviceId),
    // A surface that named no entity is the feed, whatever its entity getter
    // would answer later.
    boardScoped: spec.scope === null && spec.entity === null,
    missed: false,
  };
  watchers.add(watcher);
  scheduleSyncHeardBy(watcher);
  if (!visibilityWired && typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
    visibilityWired = true;
  }
  return {
    dispose() {
      watchers.delete(watcher);
      scheduleSyncHeardBy(watcher);
    },
  };
}

export function watchSecretInventory(deviceId, coverage, refresh, current) {
  const environment = coverage.mode === "environment";
  const scope = environment ? { kind: "environment", id: coverage.environment_id } : null;
  const entity = coverage.mode === "agent" ? [coverage.project_id, coverage.owner_id] : coverage.project_id;
  return watchChanges({
    deviceId, scope, entity, kinds: ["secrets.changed"],
    enabled: () => current() && supportsManagementCoverage(secretManagementSupport(bridgeCapabilities(deviceId)), coverage),
    optional: true, pausesWhileHidden: false, catchUpOnHold: true, refresh,
  }).dispose;
}

const watchersWhere = (matches) => [...watchers].filter(matches);

/** The entity id the feed's own item rides under (bridge `BOARD_ITEM_ID`). */
const BOARD_ITEM_ID = "board";

const isBoardItem = (item) => String(item.entity_id) === BOARD_ITEM_ID;

/** Whether the board's own item is this watcher's. The board item is a `state`
 *  item — which entities left the feed and the lists that moved — so the
 *  bridge sends it to a whole-board subscription that asked for state and to
 *  no other, and the routing here says the same. A background tier watching
 *  git and files over the whole board is not the feed and gets none of it. */
const wantsBoardItem = (watcher) => watcher.kinds.includes("state");

/** The item fields that carry a kind's body. Everything else on an item is
 *  the envelope the bridge addressed it with. */
const KIND_FIELDS = ["state", "thread", "git", "files", "terminals"];

/** The items of one flush whose entity this watcher stands for: the board item
 *  for the feed and for the whole-board watcher that reads state, every entity
 *  item for a whole-board watcher, and the ones naming an id a surface is
 *  showing for everyone else. */
function coveredBy(watcher, items) {
  const source = projectSourceScopeOf(watcher);
  if (source) return items.filter((item) => ["project_id", "source_id", "source_path"]
    .every((field) => item.project_source?.[field] === source[field]));
  items = items.filter((item) => !item.project_source);
  if (watcher.scope === "all") {
    return wantsBoardItem(watcher) ? items : items.filter((item) => !isBoardItem(item));
  }
  if (watchesBoard(watcher)) return items.filter(isBoardItem);
  const ids = entityIdsOf(watcher);
  return items.filter((item) => ids.includes(String(item.entity_id)));
}

/**
 * One item narrowed to the kinds this watcher subscribed to, or null when it
 * carries none of them.
 *
 * The bridge sends a subscription only the kinds it asked for
 * (`Subscription::wants` is scope AND kind), so this is the half of that rule
 * the client owes: a whole-board git watcher covers every entity, and handing
 * it a `state` body would have it apply a row it never asked to hear about.
 *
 * A watcher that named no kinds asked the bridge for nothing and hears items
 * whole; an item carrying no kind at all is a bare "something moved", and is
 * handed on as it arrived.
 */
function forKinds(watcher, item) {
  if (!watcher.kinds.length) return item;
  const carried = KIND_FIELDS.filter((kind) => kind in item);
  const mine = carried.filter((kind) => watcher.kinds.includes(kind)
    || kind === "files" && watcher.kinds.includes("files.hints"));
  if (!carried.length || mine.length === carried.length) return item;
  if (!mine.length) return null;
  const narrowed = { ...item };
  for (const kind of carried) {
    if (!mine.includes(kind)) delete narrowed[kind];
  }
  return narrowed;
}

/** What this watcher is handed out of one flush: the items it stands for, each
 *  cut down to the kinds it reads. */
const itemsFor = (watcher, items) =>
  coveredBy(watcher, items)
    .map((item) => forKinds(watcher, item))
    .filter(Boolean);

/** Hand a watcher what moved. A surface with no `onChanges` has no key to
 *  compare, so the item only says something moved: refetch. */
function deliverChanges(watcher, items, coverage) {
  if (!watcher.onChanges) {
    deliver(watcher);
    return;
  }
  if (watcher.pausesWhileHidden && !pageVisible()) {
    watcher.missed = true;
    return;
  }
  watcher.missed = false;
  if (watcher.captureCoverage) watcher.onChanges(items, coverage);
  else watcher.onChanges(items);
}

/** The revision the board item of this flush carries, or null for a flush
 *  that carries no board item — or one from a bridge that names no revision. */
function boardRevisionOf(items) {
  const board = items.find(isBoardItem);
  const revision = board && board.state ? board.state.revision : undefined;
  return typeof revision === "number" ? revision : null;
}

/** Whether this flush's board item is news to that device's feed. The bridge
 *  bumps the revision on every `note_board`, so an item repeating the one
 *  already seen is a flush the feed has nothing to read for. A board item that
 *  names no revision always is news: that is a bridge from before the counter,
 *  and guessing on its behalf would drop a real change. */
function boardItemIsNews(items, state) {
  const revision = boardRevisionOf(items);
  if (revision === null || !state) return true;
  if (state.boardRevision !== null && revision <= state.boardRevision) return false;
  state.boardRevision = revision;
  return true;
}

/** The ids a watcher's subscriptions are held under on the bridge — the ones
 *  `specsOf` asks for, so a frame naming one is naming this watcher. */
const subscriptionIdsOf = (watcher) => specsOf(watcher).map((spec) => spec.subscription_id);

/**
 * Who one flush is for.
 *
 * The bridge flushes per subscription and names which one, so the frame is
 * that subscription's and nobody else's. A device holds three at once and all
 * three cover the routed workspace — handing one flush to everyone it covers
 * applies it three times and pulls three times what it should.
 *
 * Two watchers still hear a frame that names another: one holding no
 * subscription of its own (a surface that named no kinds, which asked the
 * bridge for nothing and lives on whatever arrives), and — for a frame naming
 * a subscription this client does not hold, which is a bridge from before the
 * id or one replaying a session that is gone — everyone the items cover, as
 * it always was.
 */
function audienceFor(subscriptionId, deviceId) {
  const heard = [...watchers].filter((watcher) => watcher.hears(deviceId));
  const named = idText(subscriptionId);
  if (!named) return heard;
  const addressed = [];
  const unsubscribed = [];
  for (const watcher of heard) {
    const ids = subscriptionIdsOf(watcher);
    if (!ids.length) unsubscribed.push(watcher);
    else if (ids.includes(named)) addressed.push(watcher);
  }
  return addressed.length ? [...addressed, ...unsubscribed] : heard;
}

function invalidateReverseTaskPages(items, deviceId) {
  if (!deviceId) return;
  const projects = new Set(items.filter((item) => item.tasks && item.entity_id).map((item) => item.entity_id));
  for (const projectId of projects) void invalidateTaskWaitingOnBlocks(deviceId, projectId);
}

// Unaddressed and replayed frames can still wake reads. Only the named,
// currently held subscription can vouch for carried checkout observations.
function captureCoverage(watcher, state, id) {
  const call = state?.call;
  const current = state?.current;
  const wire = state?.live.get(id);
  if (!wire || !specsOf(watcher).some((spec) => spec.subscription_id === id && JSON.stringify(spec) === wire)) return () => false;
  return () => watchers.has(watcher) && state.call === call && state.current === current
    && state.live.get(id) === wire && current();
}

// Receipts update the cached timeline directly. Never let an isolated
// patch reach a watcher as a bare "something moved" invalidation.
function consumeCommentReads(items, deviceId) {
  return items.flatMap((item) => {
    if (!item.comment_reads) return [item];
    const { comment_reads: batches, ...rest } = item;
    if (bridgeCapabilities(deviceId).tasks.commentReads && Array.isArray(batches)) {
      void applyCommentReads(deviceId, item.entity_id, batches);
    }
    return Object.keys(rest).some(key => key !== "entity_id") ? [rest] : [];
  });
}

function dispatchItems(payload, deviceId) {
  const items = (Array.isArray(payload.items) ? payload.items.filter(Boolean) : [])
    .filter((item) => !item.project_source || bridgeCapabilities(deviceId).changes.projectSources);
  if (!items.length) return false;
  const list = consumeCommentReads(items, deviceId);
  if (!list.length) return true;
  invalidateReverseTaskPages(list, deviceId);
  const boardIsNews = boardItemIsNews(list, bridgeFor(deviceId));
  for (const watcher of audienceFor(payload.subscription_id, deviceId)) {
    const mine = itemsFor(watcher, list);
    if (!mine.length || (watchesBoard(watcher) && !boardIsNews)) continue;
    const coverage = watcher.captureCoverage ? captureCoverage(watcher, bridgeFor(deviceId), idText(payload.subscription_id)) : undefined;
    deliverChanges(watcher, mine, coverage);
  }
  scheduleSync(deviceId);
  return true;
}

/** Who each kind of event wakes. A subscription flush is routed item by item,
 *  and that is the whole of what this client acts on. A kind with no entry
 *  here is an event this client does not act on. */
const EVENT_DISPATCHERS = new Map([["changes", dispatchItems]]);

// Project the UpdateStatus wire shape at the push boundary. Envelope metadata
// belongs to the session and must never become cached domain state.
const UPDATE_STATUS_FIELDS = [
  "running_version", "platform", "development_build", "latest_release",
  "last_checked_at", "state", "last_error", "update_available", "can_install",
  "can_replace_development_build", "running_from_cargo_target",
];
function updateStatusPayload(payload) {
  return Object.fromEntries(UPDATE_STATUS_FIELDS.filter((field) => Object.hasOwn(payload, field))
    .map((field) => [field, payload[field]]));
}

/** Events about the machine rather than anything on it, acted on whether or
 *  not its change subscriptions are armed. */
const DEVICE_EVENTS = new Map([
  ["writes.confirmed", dispatchWriteConfirmation],
  ["writes.progress", dispatchWriteConfirmation],
  ["bridge.update_status", (payload, deviceId) => {
    void rememberBridgeUpdateStatus(deviceId, updateStatusPayload(payload));
  }],
  ["project.space_changed", (_payload, deviceId) => {
    const state = bridgeFor(deviceId);
    if (state?.current() && state.adapter?.capabilities.spaces?.v1) refetchEverything(deviceId);
  }],
  ["icons.changed", (_payload, deviceId) => {
    const state = bridgeFor(deviceId);
    if (state?.current() && state.adapter?.capabilities.icons?.v1) iconsChangedOn(deviceId);
  }],
  ["models.changed", (_payload, deviceId) => modelsChangedOn(deviceId)],
  ["harnesses.changed", ({ revision }, deviceId) => harnessesChangedOn(deviceId, revision)],
  ["compaction.changed", (payload, deviceId) => refreshCompactionOn(deviceId, payload)],
  ["secrets.changed", (payload, deviceId) => {
    const state = bridgeFor(deviceId);
    if (state?.current() && state.adapter?.capabilities.secrets?.metadataEvents) secretsChangedOn(deviceId, payload);
  }],
  ["webhooks.changed", (payload, deviceId) => {
    const state = bridgeFor(deviceId);
    if (state?.current() && state.adapter?.capabilities.webhooks?.v1) webhooksChangedOn(deviceId, payload);
  }],
  ["alerts.changed", (payload, deviceId) => {
    const state = bridgeFor(deviceId);
    if (state?.current() && state.adapter?.capabilities.alerts?.v1) alertsChangedOn(deviceId, payload);
  }],
  ["project.library_changed", (payload, deviceId) => projectLibraryChangedOn(deviceId, payload)],
]);

function refreshCompactionOn(deviceId, event) {
  const state = bridgeFor(deviceId);
  const adapter = state?.adapter;
  if (!adapter?.capabilities.compaction?.harnessThresholds) return;
  void invalidateCompactionCaches({ deviceId, call: adapter.call, capabilities: adapter.capabilities, apiVersion: state.apiVersion,
    active: () => state.current() && bridgeFor(deviceId)?.adapter === adapter }, event);
}

/** A change event off one device's session. Ignored entirely while that device
 *  is unarmed — an old bridge sends none, and a client that never greeted must
 *  behave as if it could not hear them. Returns whether the event was one we act
 *  on. */
export function dispatchChangeEvent(payload, deviceId = null) {
  const aboutTheDevice = DEVICE_EVENTS.get(payload?.type);
  if (aboutTheDevice && deviceId) {
    aboutTheDevice(payload, deviceId);
    return true;
  }
  if (!payload || !armedFor(deviceId)) return false;
  const dispatch = EVENT_DISPATCHERS.get(payload.type);
  return dispatch ? dispatch(payload, deviceId) : false;
}

/** Refetch everything on screen that hears this device, once. What a reconnect
 *  does: the socket was down, every event sent during the gap went nowhere, and
 *  no amount of listening will get them back. */
export function refetchEverything(deviceId = null) {
  const woken = spansDevices(deviceId) ? [...watchers] : watchersWhere((watcher) => watcher.hears(deviceId));
  woken.forEach(deliver);
  woken.forEach((watcher) => scheduleSyncHeardBy(watcher));
}

/** Who is greeting: this SPA, the build it was stamped as (the git SHA in a
 *  CI build, `dev` otherwise — the same value the version watcher compares),
 *  and the API range it speaks. */
function clientDeclaration() {
  return {
    name: "spa",
    version: import.meta.env.VITE_BUILD_VERSION || "dev",
    api_range: SPA_API_RANGE,
  };
}

/** Greet in subscriptions mode, the only mode a bridge serves: there is no
 *  legacy greeting to start from and no second greeting to switch over. A
 *  bridge that does not advertise `changes.subscriptions` in its answer is
 *  asked for nothing. */
export async function requestSessionHello(call, strict = false) {
  try {
    return await call("session.hello", { client: clientDeclaration(), changes: "subscriptions" });
  } catch (error) {
    if (strict && !/unknown method|method not found/i.test(String(error?.message || ""))) throw error;
    return null; // an old bridge, or one that dropped mid-greeting
  }
}

/** Greet once. A slower old device can answer after its session has been
 *  replaced: its features and gap belong to that old session, not to this
 *  device now. */
async function negotiate(call, isCurrent, strict, receivedGreeting) {
  const greeting = receivedGreeting ?? await requestSessionHello(call, strict);
  return { greeting, current: isCurrent() };
}

/** The session this device's desired map is now held on. It holds none of it
 *  yet — a reconnect is a new session, and a re-greet of the same one has
 *  dropped whatever it had — so the whole map is replayed. */
function adoptGreetedSession(state, call, http) {
  if (!(state.http && http && state.call === call)) clearSubscriptionState(state);
  state.call = call;
  state.http = http;
  // The gap behind this session announced nothing and the bridge answering it
  // may not be the one that counted to the revision last seen, so the first
  // board item of the new session always refreshes.
  state.boardRevision = null;
  setSubscriptionsMode(state, bridgeCapabilities(state.deviceId).changes.subscriptions);
  scheduleSync(state.deviceId);
}

/** A bridge no adapter here claims. Nothing is armed and nothing is asked of
 *  it: that machine answers nothing until a greeting selects an adapter. */
function abandonBridge(state) {
  armChangeEvents(null, state.deviceId);
  state.call = null;
  clearSubscriptionState(state);
  setSubscriptionsMode(state, false);
  return false;
}

/**
 * Greet a freshly live session: ask what that bridge can do, arm event mode if
 * it pushes, and read everything about it once.
 *
 * Every live session comes through here — an account's first, a reconnect, a
 * device joining the ones already open — and each of them has a gap behind it
 * that announced nothing, so the refetch is unconditional. So is the re-arming
 * and the re-selection: both are facts about one bridge, and a bridge that has
 * just been restarted or updated may not do what it did the last time.
 *
 * A bridge that predates push invalidation refuses `session.hello`. That is the
 * feature detection, and it is the whole of it — the client goes back to
 * polling with nothing to configure.
 *
 * @param call the session's rpc, which the greeting rides.
 * @param deviceId the machine this session is on; every fact the greeting
 *   settles is kept under it.
 * @param isCurrent whether the session greeted still owns this device when its
 *   greeting lands; a late one retains only historical capability evidence.
 * @param isHistoryCurrent whether its original account/device still exists.
 * @param onGreeting hears the greeting a current session got, as sent.
 * @param install is handed what `selectAdapter` picked — `{ create }` or
 *   `{ unsupported }` — and returns the adapter now installed, or null. The
 *   session installs it on itself this way; without one the adapter is bound
 *   to `call` here.
 */
export async function greetBridge(
  call,
  {
    deviceId = null,
    isCurrent = () => true,
    isHistoryCurrent,
    onGreeting = () => {},
    acceptGreeting = () => true,
    install = (selection) => (selection.unsupported ? null : selection.create(call)),
    strict = false,
    receivedGreeting,
    beforeRefresh,
  } = {},
) {
  const { greeting, current } = await negotiate(call, isCurrent, strict, receivedGreeting);
  const accepted = acceptCurrentGreeting(current, isCurrent, acceptGreeting, greeting);
  const adapter = installAcceptedGreeting(accepted, install, greeting);
  rememberGreetingEvidence(deviceId, greeting, adapter, isCurrent, isHistoryCurrent);
  // Installing announces device state; a listener may issue another greeting
  // synchronously. That newer greeting now owns the shared bridge state too.
  if (!accepted) return changeEventsArmed(deviceId);
  if (!isCurrent()) return changeEventsArmed(deviceId);
  return publishGreeting(call, deviceId, greeting, adapter, onGreeting, isCurrent, beforeRefresh);
}

function installAcceptedGreeting(accepted, install, greeting) {
  return accepted ? install(selectAdapter(greeting)) : null;
}

/** A missing hello is no capability evidence. Keep this rule shared by the
 * historical and live writers; a real legacy hello still records false. */
function rememberGreetingEvidence(deviceId, greeting, adapter, isCurrent, isHistoryCurrent) {
  if (!greeting) return;
  rememberGreetingHistory(deviceId, greeting, isCurrent, isHistoryCurrent);
  if (!adapter || !isCurrent()) return;
  rememberGreetedReviews(deviceId, adapter, isCurrent);
  const current = () => isCurrent() && bridgeFor(deviceId)?.adapter === adapter;
  void rememberEnvironmentSupport(deviceId, adapter.capabilities, current, greeting.bridge_epoch ?? null);
  void rememberCompactionSupport(deviceId, adapter.capabilities, current);
  void rememberCommentReadSupport(deviceId, adapter.capabilities, current);
  void rememberSubtaskSupport(deviceId, adapter.capabilities, current);
  void rememberWebhookSupport(deviceId, adapter.capabilities, current);
  void rememberAlertSupport(deviceId, adapter.capabilities, current);
}

function acceptCurrentGreeting(current, isCurrent, acceptGreeting, greeting) {
  return current && isCurrent() && acceptGreeting(greeting);
}

function rememberGreetingHistory(deviceId, greeting, isCurrent, isHistoryCurrent) {
  // Hello already rides the authenticated device session. Supersession revokes
  // its dispatch authority, but does not erase its capability evidence.
  if (isHistoryCurrent && !isHistoryCurrent()) return;
  const waitingOn = Array.isArray(greeting?.capabilities) && greeting.capabilities.includes("tasks.waitingOn");
  void rememberTaskWaitingOnSupport(deviceId, { tasks: { waitingOn } }, isCurrent);
}

// Storage recovery must never hold a greeting open. Refresh again after the
// capability write, so an upgraded bridge fills reviews even if the first
// sync ran before this write. Superseded greetings cannot change the record.
function rememberGreetedReviews(deviceId, adapter, isCurrent) {
  void rememberReviewSupport(deviceId, adapter?.capabilities, isCurrent).then((written) => {
    if (written && adapter?.capabilities.reviews?.get && isCurrent()) refetchEverything(deviceId);
  });
}

/** Hear every greeting that settles what a machine's bridge can do — a
 *  reconnect's included — once capability readers see it. Answers the way to
 *  stop. For a surface that wanted something of a machine before it could be
 *  asked, and asks again when it greets. */
export function onBridgeGreeted(listener) {
  greetedListeners.add(listener);
  return () => greetedListeners.delete(listener);
}

const greetedListeners = new Set();

function announceGreeted(deviceId) {
  for (const listener of [...greetedListeners]) {
    try {
      listener(deviceId);
    } catch (error) {
      console.warn("a greeting listener threw:", error);
    }
  }
}

/** Publish the current selection to capability readers and subscriptions. */
function publishGreeting(call, deviceId, greeting, adapter, onGreeting, isCurrent, beforeRefresh) {
  const state = bridgeState(deviceId);
  const apiVersion = greetingVersion(greeting);
  if (state.apiVersion !== apiVersion) state.invalidSpecs.clear();
  state.apiVersion = apiVersion;
  state.adapter = adapter || null;
  state.current = isCurrent;
  announceGreeted(state.deviceId);
  if (!state.adapter) return abandonBridge(state);
  // Into the cache, where the views that draw Needs you read it (#144).
  void rememberNeedsYouRule(deviceId, state.adapter.capabilities);
  // And whether Done there deletes the branch (#87).
  void rememberBranchDelete(deviceId, state.adapter.capabilities);
  // And whether its agents name the agent that made them (#221).
  void rememberConversationResetSupport(deviceId, state.adapter.capabilities);
  void rememberAgentLineageSupport(deviceId, state.adapter.capabilities);
  // And whether its sources can be edited in place (#228).
  void rememberSourceEditSupport(deviceId, state.adapter.capabilities);
  // And whether it measures its workspaces' sizes when asked (#273).
  void rememberWorkspaceSizeSupport(deviceId, state.adapter.capabilities);
  void rememberWorkspaceLockSupport(deviceId, state.adapter.capabilities);
  void rememberProjectAgentsSupport(deviceId, state.adapter.capabilities, () => bridgeFor(deviceId)?.adapter === adapter);
  void rememberProjectFilesSupport(deviceId, state.adapter.capabilities);
  void rememberProjectChangesSupport(deviceId, state.adapter.capabilities);
  void rememberProjectTerminalSupport(deviceId, state.adapter.capabilities);
  void rememberFileUploadSupport(deviceId, state.adapter.capabilities);
  // And whether task body writes compare their original hash (#347).
  void rememberTaskChecklistSupport(deviceId, state.adapter.capabilities, () => bridgeFor(deviceId)?.adapter === adapter);
  // And which of the device dashboard's reads it serves (#275).
  // Keep version gates in effect for controls painted from the cache.
  const methods = Array.isArray(greeting.capabilities) ? greeting.capabilities : [];
  void rememberDeviceMethodSupport(deviceId, methods.filter((method) =>
    (method !== "connections.setup" || adapter.capabilities.connections?.setup)
    && (method !== "agent.rename" || adapter.capabilities.agents?.rename)
    && (method !== "inbox.pin" || adapter.capabilities.inbox?.pin)));
  onGreeting(greeting);
  armChangeEvents(greeting, deviceId);
  adoptGreetedSession(state, call, Boolean(beforeRefresh));
  if (beforeRefresh) return refreshAfterSubscriptions(state, call, isCurrent, beforeRefresh);
  refetchEverything(deviceId);
  return changeEventsArmed(deviceId);
}

// HTTP settles the first subscription diff before releasing reads. A refused
// spec is local to that watch. A pending one can land later and catch up.
async function refreshAfterSubscriptions(state, call, isCurrent, beforeRefresh) {
  await subscriptionsSettledFor(state.deviceId);
  if (state.call !== call || !isCurrent()) return false;
  if (!state.subscriptions) throw new Error("The bridge could not establish live subscriptions.");
  beforeRefresh();
  if (state.call !== call || !isCurrent()) return false;
  refetchEverything(state.deviceId);
  return changeEventsArmed(state.deviceId);
}
