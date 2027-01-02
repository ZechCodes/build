import { supportsHttpTaskListV2, taskReadRoute, v2Refusal } from "./taskListV2.js";
import { createTaskRecordValidators, TASK_TIMELINE_V2, taskHistoryCursorRefusal, taskHistoryV2 } from "./taskHistoryV2.js";
import { createAssetStreams } from "./assetRequests.js";
import { SPA_API_RANGE } from "./bridgeApi/index.js";
import { supportsTerminalWebSocket } from "./bridgeApi/v1/index.js";
import { createBridgeEpoch, endedOpeningError } from "./bridgeEpoch.js";
import { httpFailure } from "./httpEndpoint.js";
import { httpRequest } from "./httpFetch.js";
import { createLargeCallLane } from "./httpLargeCalls.js";
import { scopedSyncDiagnosticKind } from "./scopedSyncDiagnostics.js";
import { syncDiagnostics } from "./syncDiagnostics.js";
import { TERMINAL_PROTOCOL } from "./terminalWebSocket.js";
import { voiceOpeningSupport } from "./voiceAgent/descriptor.js";
import { createSoleVoice } from "./voiceAgent/soleVoice.js";

const spaceOperations = [["project_set_space", "project.set_space"], ["space_key_get", "space.key_get"], ["space_key_install", "space.key_install"]];
const iconOperations = [["icon_list", "icon.list"], ["icon_read", "icon.read"], ["icon_set", "icon.set"]];
const taskSecretDetailOperation = "tasks_secretDetail";
const managementOperations = ["secrets_inventory", "secrets_edit"];
// Older bridges predate these operations.
const legacyOptionalOperations = [
  ...spaceOperations.map(([id]) => id),
  ...iconOperations.map(([id]) => id),
  "agent_rename",
  "conversation_set_inbox_pin", "tasks_set_inbox_pin",
  "workspace_resume", "workspace_suspend", "workspace_set_auto_suspend",
  "connections_setup",
  taskSecretDetailOperation, ...managementOperations,
  "project_set_task_stall_thresholds", "tasks_dismiss_ask", "thread_dismiss_failed",
  "tasks_file", "bridge_install_rift", "bridge_rift_install_status", "device_metrics",
  "device_metrics_history", "project_activity", "project_activity_commits", "project_disk", "project_measure_disk",
  "conversation_complete", "conversation_snooze", "conversation_unsnooze", "tasks_snooze", "tasks_unsnooze",
  "project_asset_read", "project_library", "project_page", "thread_user_messages",
  "transcription_cancel", "transcription_configure", "transcription_settings", "transcription_start", "transcription_status",
  "transcription_engine_cancel", "transcription_engine_install", "transcription_engine_remove", "transcription_engine_status",
  "transcription_live_append", "transcription_live_cancel", "transcription_live_start", "transcription_live_status",
  "project_delete_preview",
];
// A 3.54.0 bridge withholds the webhook operations; a 3.69.0 one withholds the
// alert and level operations until it keeps alerts. Voice discovery requires
// an authorized voice Opening.
const bridgeWithheldOperations = [
  "webhooks_calls", "webhooks_delete", "webhooks_list", "webhooks_rotate",
  "alerts_answer", "alerts_clear", "alerts_list", "alerts_snooze", "alerts_unsnooze", "conversation_set_level", "tasks_set_level",
  "voice_services_list",
];
// An opening may omit these; a call to one then refuses locally as unsupported.
// fixtures/api/http/optional-operations.json pins both groups for the SPA,
// desktop and bridge tests.
const optionalOperations = new Set([...legacyOptionalOperations, ...bridgeWithheldOperations]);

const optionsOf = (options) => typeof options === "number" || options === null ? { timeoutMs: options } : options;
const handle = (value) => typeof value === "string" && value.length > 0 && value.length <= 128;

export function validateHttpOpening(opening, routes) {
  validateTransport(opening?.transport, routes);
  if (!handle(opening.session_id) || !handle(opening.opening_generation) || !opening.greeting) throw httpFailure("protocol");
}

function validateTransport(transport, routes) {
  if (transport?.resource_manifest_version !== 1 || transport.terminal !== "webrtc" || transport.durable_events !== false) throw httpFailure("unsupported");
  if (!Array.isArray(transport.operation_ids) || !routes.operationIds().every((id) => optionalOperations.has(id) || transport.operation_ids.includes(id))) throw httpFailure("unsupported");
}

const protocolToken = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;

export function terminalWebSocketMode(opening) {
  if (!Object.hasOwn(opening.transport, "terminal_websocket")) return "webrtc";
  const descriptor = opening.transport.terminal_websocket;
  if (!validTerminalDescriptor(descriptor)) return "protocol_error";
  if (descriptor.version > 1) return descriptor.protocol === TERMINAL_PROTOCOL ? "protocol_error" : "webrtc";
  return descriptor.protocol === TERMINAL_PROTOCOL && supportsTerminalWebSocket(opening.greeting) ? "wss" : "protocol_error";
}

function validTerminalDescriptor(descriptor) {
  return Number.isSafeInteger(descriptor?.version) && descriptor.version >= 1
    && typeof descriptor.protocol === "string" && protocolToken.test(descriptor.protocol);
}

function terminalModeFor(opening, endpoint, wssOnly) {
  const advertised = terminalWebSocketMode(opening);
  if (advertised === "wss" && typeof endpoint.openTerminal === "function") return "wss";
  if (wssOnly) return "update_required";
  return advertised === "protocol_error" ? advertised : "webrtc";
}

const terminalFailure = new Map([["protocol_error", "protocol"], ["update_required", "terminal_update_required"]]);

function terminalAccess({ endpoint, opening, bridgeEpoch, current, closeListeners, wssOnly }) {
  const terminalTransport = terminalModeFor(opening, endpoint, wssOnly);
  const terminal = new AbortController();
  const retire = () => terminal.abort(httpFailure("scope_ended"));
  const stopWatching = bridgeEpoch.onChange(retire);
  closeListeners.add(() => { stopWatching(); retire(); });
  return {
    terminalTransport,
    async openTerminal({ signal, retry } = {}) {
      if (!current() || terminal.signal.aborted) throw httpFailure("scope_ended");
      if (terminalTransport !== "wss") throw httpFailure(terminalFailure.get(terminalTransport) || "unsupported");
      return endpoint.openTerminal(opening, {
        signal: signal ? AbortSignal.any([terminal.signal, signal]) : terminal.signal,
        ...(retry === true && { retry: true }),
      });
    },
  };
}

function voiceAccess({ endpoint, opening, bridgeEpoch, current, closeListeners }) {
  let accepted;
  const sole = createSoleVoice();
  closeListeners.add(sole.retire);
  const voiceSupport = () => accepted && current() && endpoint.voiceCurrent?.(opening) ? accepted : null;
  return {
    voiceSupport,
    voiceOffered: () => accepted,
    async openVoice(options) {
      const support = voiceSupport();
      if (!support) throw httpFailure("voice_unavailable");
      return sole.open({ ...options, tools: support.tools ? options.tools : undefined },
        (session) => endpoint.openVoice(opening, session));
    },
    acceptGreeting(greeting, options) {
      if (!bridgeEpoch.acceptGreeting(greeting, options)) return false;
      sole.retire();
      const support = voiceOpeningSupport(opening, greeting);
      accepted = support?.services && endpoint.voiceBoundSelection === false ? { ...support, boundSelection: false } : support;
      if (support?.localDebug && endpoint.voiceLocalDebug === false) accepted = { ...accepted, localDebug: false };
      return true;
    },
  };
}

/** The bridge's streamed files, or null where it or this client has none. */
function assetAccess({ endpoint, opening, closeListeners }) {
  if (opening.transport.asset_stream?.version !== 1 || typeof endpoint.fetchAsset !== "function") return { assets: null };
  const lifetime = new AbortController();
  closeListeners.add(() => lifetime.abort(httpFailure("scope_ended", true)));
  const streams = createAssetStreams({
    lifetime: lifetime.signal, fetchAsset: (headers, signal, request) => endpoint.fetchAsset(opening, headers, signal, request),
  });
  const nativeSave = endpoint.saveAsset && ((locator, { signal, ...options }) => endpoint.saveAsset(locator, {
    ...options, signal: AbortSignal.any([lifetime.signal, signal]),
  }));
  return { assets: { ...streams, nativeSave, library: opening.transport.library_asset_stream?.version === 1 } };
}

function applicationWatchStream(endpoint, opening, subscription, check) {
  if (!["websocket", "sse-v2"].includes(subscription.kind) || typeof endpoint.requestV2 !== "function") return null;
  return {
    binding: subscription.binding, databaseId: subscription.databaseId, carriedData: subscription.carriedData,
    request(path, method, body, options) {
      check(); return endpoint.requestV2(opening, path, method, body, options);
    },
  };
}

const validHello = (data, opening) => data?.durable === false && data.recovery === "current_state_refresh"
  && data.opening_generation === opening.opening_generation && data.bridge_epoch === opening.greeting.bridge_epoch;

function refusal(frame) {
  return Object.assign(new Error(frame.error), {
    error_code: frame.error_code, retryable: frame.retryable === true, details: frame.details, uncertain: false, bridgeRefusal: true,
  });
}

export async function openHttpSession({ endpoint, routes, wssOnly = false, onPush = () => {}, onLost = () => {}, isCurrent = () => true }) {
  let closed = false;
  let subscription;
  let opening;
  let adapter = null;
  let hello = false;
  let greetingCall = null;
  let gateRelease;
  const gate = new Promise((resolve) => { gateRelease = resolve; });
  let refreshRelease;
  const refreshGate = new Promise((resolve) => { refreshRelease = resolve; });
  const controllers = new Set();
  const pushListeners = new Set([onPush]);
  const writeListeners = new Set();
  const closeListeners = new Set();
  const bridgeEpoch = createBridgeEpoch();
  const taskValidators = createTaskRecordValidators();
  const current = () => !closed && isCurrent();
  const check = () => { if (!current()) throw httpFailure("scope_ended"); };

  const close = () => {
    if (closed) return;
    closed = true;
    taskValidators.close();
    gateRelease();
    refreshRelease();
    for (const controller of controllers) controller.abort(httpFailure("scope_ended"));
    controllers.clear();
    subscription?.close();
    endpoint.close();
    for (const listener of [...closeListeners]) { try { listener(); } catch { /* Retire every owned resource. */ } }
    closeListeners.clear();
    pushListeners.clear(); writeListeners.clear();
  };
  const lose = (error = httpFailure("stream_reset")) => {
    if (closed) return;
    close();
    onLost(error);
  };
  const take = async ({ event, data }) => {
    if (!current()) return;
    if (event === "hello") {
      if (hello || !validHello(data, opening)) {
        lose(stagedFailure("protocol", "protocol")); throw httpFailure("protocol");
      }
      hello = true;
      return;
    }
    if (!hello) { lose(stagedFailure("protocol", "protocol")); throw httpFailure("protocol"); }
    if (["reset_required", "closing"].includes(event)) { lose(streamFailure(data)); return; }
    await takePush(event, data);
  };
  const takePush = async (event, data) => {
    if (event !== "v2-event") {
      if (!["changes", "operation", "event"].includes(event)) return;
      if (!bridgeEpoch.accepts(data)) { lose(stagedFailure("stream_reset", "epoch")); return; }
      publishWrite(data);
    }
    for (const listener of [...pushListeners]) await listener(data);
  };
  const publishWrite = (frame) => {
    if (!["writes.confirmed", "writes.progress"].includes(frame.type) && frame.write?.phase !== "ack") return;
    for (const listener of [...writeListeners]) listener(frame);
  };

  try {
    opening = await endpoint.open(SPA_API_RANGE);
    check(); validateHttpOpening(opening, routes);
    bridgeEpoch.acceptGreeting(opening.greeting, { isCurrent: current });
    endpoint.onLost?.(lose);
    subscription = await endpoint.subscribe(opening, take);
    check();
    if (!hello) throw httpFailure("protocol");
  } catch (error) {
    close(); throw error;
  }

  const awaitRefresh = async (method, options) => {
    if (!["session.hello", "ping", "changes.subscribe", "changes.unsubscribe"].includes(method)) {
      await httpRequest(() => refreshGate, { signal: optionsOf(options)?.signal, timeoutMs: 0, isCurrent: current });
      check();
    }
  };
  const taskListV2 = supportsHttpTaskListV2(endpoint, opening);
  const supportsHistory = (operation) => endpoint.resourceV2 === true && endpoint.taskHistoryV2 !== false
    && opening.transport.operation_ids.includes(operation) && opening.greeting.capabilities?.includes(operation) === true;
  const resourceFor = (method, params, options) => {
    const history = taskHistoryV2(method, params, options, supportsHistory, taskValidators);
    if (history) return history;
    if (method === "tasks.get" && params.before) throw taskHistoryCursorRefusal();
    return taskReadRoute(method, params, taskListV2, routes);
  };
  const wireCall = async (method, params = {}, options = {}) => {
    check();
    // Time the refresh and large-call queues separately from the first
    // dispatch. HTTPS sends a final reply without an RPC receipt.
    const timing = syncDiagnostics.itemQueued(method, scopedSyncDiagnosticKind(method, params));
    try {
      await awaitRefresh(method, options);
      const heldOptions = optionsOf(options) || {};
      const { route, result } = resourceFor(method, params, heldOptions);
      if (!opening.transport.operation_ids.includes(route.operationId)) throw httpFailure("unsupported");
      const response = await largeCalls(route, heldOptions.signal, () => sendOnce(method, route, heldOptions, timing));
      syncDiagnostics.itemSettled(timing, "reply");
      return result(response);
    } catch (error) {
      syncDiagnostics.itemSettled(timing, error?.bridgeRefusal ? "reply" : error?.timedOut ? "path-timeout" : null);
      throw error;
    }
  };
  const sendOnce = async (method, route, heldOptions, timing) => {
    const timeoutMs = Object.hasOwn(heldOptions, "timeoutMs") ? heldOptions.timeoutMs : defaultTimeout(method);
    const assertCurrent = () => { check(); heldOptions.assertCurrent?.(); };
    const assertReplyCurrent = () => { check(); (heldOptions.assertReplyCurrent ?? heldOptions.assertCurrent)?.(); };
    assertCurrent();
    if (controllers.size >= 128) throw Object.assign(httpFailure("busy"), { retryable: true });
    const controller = new AbortController();
    controllers.add(controller);
    const signal = heldOptions.signal ? AbortSignal.any([controller.signal, heldOptions.signal]) : controller.signal;
    let sent = false;
    try {
      return await httpRequest(async (requestSignal) => {
        assertCurrent();
        sent = true;
        syncDiagnostics.itemStart(timing);
        const frame = await endpoint.request(opening, route, { ...heldOptions, timeoutMs, signal: requestSignal, subscriptionId: subscription.binding });
        assertReplyCurrent();
        if (route.v2) {
          if (typeof frame?.code === "string" && frame.status >= 400) throw v2Refusal(frame);
          return frame;
        }
        if (requiresEpoch(frame) && !bridgeEpoch.accepts(frame)) { lose(stagedFailure("stream_reset", "epoch")); throw endedOpeningError(method, true); }
        if (typeof frame.error === "string") throw refusal(frame);
        if (frame.ok !== true) throw httpFailure("protocol", true);
        publishWrite(frame);
        return heldOptions.write ? frame : frame.result;
      }, { signal, timeoutMs, isCurrent: current });
    } catch (error) {
      if (!error.bridgeRefusal) error.uncertain = sent;
      throw error;
    } finally {
      controllers.delete(controller);
    }
  };

  const spaceRoutes = spaceOperations.every(([id, method]) => opening.transport.operation_ids.includes(id) && routes.has(method));
  const iconRoutes = iconOperations.every(([id, method]) => opening.transport.operation_ids.includes(id) && routes.has(method));
  const taskSecretRoute = opening.transport.operation_ids.includes(taskSecretDetailOperation);
  const managementRoutes = managementOperations.every(id => opening.transport.operation_ids.includes(id))
    && routes.has("secrets.inventory") && routes.has("secrets.edit");
  const rawCall = (method, params, options) => {
    try { check(); } catch (error) { return Promise.reject(error); }
    if (method !== "session.hello") return wireCall(method, params, options);
    if (!routes.has(method)) return Promise.resolve(opening.greeting);
    // This opening never rebinds a stream. Its producer activation is one
    // correlated resource request, even when two greeting readers join it.
    greetingCall ||= greetWithRetries(method, params, options);
    return greetingCall;
  };
  // The bridge's hello replaces this session's producers, so repeating one
  // after a busy or unanswered attempt is idempotent. The whole episode spends
  // one budget (the caller's deadline, else the hello's own), so a silent
  // bridge ends it as one timeout would. A failure is not remembered: the next
  // reader asks again rather than inheriting it.
  const greetWithRetries = async (method, params, options) => {
    const held = optionsOf(options) || {};
    const budget = greetingBudget(Object.hasOwn(held, "timeoutMs") ? held.timeoutMs : defaultTimeout(method));
    try {
      for (let attempt = 1; ; attempt += 1) {
        const options = { ...held, timeoutMs: budget.attemptTimeout() };
        const greeting = watchStream
          ? watchStream.request("/v2/session/client", "PUT", params, { ...options, binding: watchStream.binding })
          : wireCall(method, params, options);
        const outcome = await greeting.then((greeting) => ({ greeting }), (error) => ({ error }));
        if (!outcome.error) return outcome.greeting;
        const delay = transientGreetingFailure(outcome.error) ? budget.pauseBefore(attempt + 1) : -1;
        if (delay < 0) throw outcome.error;
        await pauseOrEnd(delay, held.signal);
      }
    } catch (error) {
      greetingCall = null;
      throw error;
    }
  };
  const pauseUnlessClosed = (delay, signal) => new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer); closeListeners.delete(finish); signal?.removeEventListener("abort", finish); resolve();
    };
    const timer = setTimeout(finish, delay);
    closeListeners.add(finish);
    signal?.addEventListener("abort", finish, { once: true });
  });
  const pauseOrEnd = async (delay, signal) => { await pauseUnlessClosed(delay, signal); check(); signal?.throwIfAborted(); };
  const largeCalls = createLargeCallLane({
    waitFor: async (turn, signal) => { await httpRequest(() => turn, { signal, timeoutMs: 0, isCurrent: current }); check(); },
    pause: pauseOrEnd,
  });

  const watchStream = applicationWatchStream(endpoint, opening, subscription, check);

  return {
    deviceId: endpoint.identity.deviceId, sessionId: opening.session_id, transport: "http",
    ...terminalAccess({ endpoint, opening, bridgeEpoch, current, closeListeners, wssOnly }),
    ...voiceAccess({ endpoint, opening, bridgeEpoch, current, closeListeners }),
    ...assetAccess({ endpoint, opening, closeListeners }),
    bridgeEpoch, rawCall, watchStream, taskListV2: () => taskListV2,
    allowRefresh: refreshRelease,
    onClose(fn) { if (closed) fn(); else closeListeners.add(fn); return () => closeListeners.delete(fn); },
    async call(method, params = {}, options = {}) {
      if (method === "session.hello" || method === "ping") return rawCall(method, params, options);
      await httpRequest(() => gate, { signal: optionsOf(options)?.signal, timeoutMs: 0, isCurrent: current });
      check();
      if (!adapter) throw httpFailure("unsupported");
      return adapter.call(method, params, options);
    },
    installAdapter(selection, options) {
      adapter = selection && !selection.unsupported ? selection.create(rawCall, {
        ...options, taskSecretRoute, managementRoutes, iconRoutes, spaceRoutes, v1TimelinePaging: false,
        taskHistoryV2: supportsHistory(TASK_TIMELINE_V2),
      }) : null;
      gateRelease(); return adapter;
    },
    adapter: () => adapter,
    onPush: (fn) => { pushListeners.add(fn); return () => pushListeners.delete(fn); },
    onWriteFrame: (fn) => { writeListeners.add(fn); return () => writeListeners.delete(fn); },
    fail: close, close,
  };
}

const GREETING_RETRY_MS = 500;
const GREETING_MIN_ATTEMPT_MS = 1000;
const GREETING_JITTER = 0.2;
const transientGreetingCodes = new Set(["busy", "overloaded", "unavailable", "timeout", "network"]);
const transientGreetingFailure = (error) => error?.retryable === true || transientGreetingCodes.has(error?.error_code ?? error?.code);
const greetingRetryDelay = (attempt) => Math.round(GREETING_RETRY_MS * 2 ** (attempt - 1) * (1 + GREETING_JITTER * (Math.random() * 2 - 1)));
// One deadline for a whole greeting episode. Each attempt gets what is left;
// a retry needs room for its pause plus a useful attempt, else the episode ends
// with the last failure. Without a budget (null/0) nothing bounds a retry, so
// the one attempt is all there is.
function greetingBudget(timeoutMs) {
  const deadline = timeoutMs > 0 ? performance.now() + timeoutMs : Infinity;
  const remaining = () => deadline - performance.now();
  return {
    attemptTimeout: () => (deadline === Infinity ? timeoutMs : Math.max(1, Math.ceil(remaining()))),
    pauseBefore: (attempt) => {
      const pause = greetingRetryDelay(attempt - 1);
      return deadline !== Infinity && remaining() - pause >= GREETING_MIN_ATTEMPT_MS ? pause : -1;
    },
  };
}
const defaultTimeout = (method) => method === "workspace.get" ? null : 12000;
const requiresEpoch = (frame) => typeof frame?.error !== "string" || frame.bridge_epoch !== undefined;
const stagedFailure = (code, stage) => Object.assign(httpFailure(code), { stage });
const streamFailure = (data) => stagedFailure(data?.reason === "credentials_closed" ? "authentication" : "stream_reset", "stream");
