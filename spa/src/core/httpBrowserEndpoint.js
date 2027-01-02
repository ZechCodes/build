import { TASK_LIST_V2 } from "./taskListV2.js";
import { TASK_DETAIL_V2 } from "./taskHistoryV2.js";
import { advertisesDynamicModels } from "./dynamicModelCatalog.js";

import { canonicalBridgeOrigin, httpFailure } from "./httpEndpoint.js";
import { boundedJson, httpRequest, jsonHeaders } from "./httpFetch.js";
import { APPLICATION_PROTOCOL, openApplicationSocket } from "./httpApplicationSocket.js";
import { createStreamWatch, readTransientEvents } from "./httpSse.js";
import { openTerminalWebSocket } from "./terminalWebSocket.js";
import { createBrowserVoiceAccess } from "./voiceAgent/browserAccess.js";

const LIFECYCLE_BYTES = 64 * 1024;
const RESPONSE_BYTES = 8 * 1024 * 1024;
const REQUEST_BYTES = 1024 * 1024;
const OPEN_TIMEOUT_MS = 5000;
const RENEWAL_ATTEMPT_MS = 5000;
const RENEWAL_RETRY_MS = 1000;
const RENEWAL_MIN_ATTEMPT_MS = 1000;
const RENEWAL_JITTER = 0.2;
const renewalDelay = (wait) => Math.min(20_000 - Math.random() * 1000, wait * 2 / 3);
const segment = (value) => encodeURIComponent(value);
const sameOpening = (held, current) => held?.session_id === current?.session_id && held?.opening_generation === current?.opening_generation;
const withBody = (encoded) => encoded === undefined ? {} : { body: encoded };

export function createBrowserHttpEndpoint({
  grant, fetchImpl = fetch, isCurrent = () => true, now = Date.now, monotonic = () => performance.now(),
  callerOrigin = globalThis.location?.origin,
  createWebSocket = (url, protocols) => new WebSocket(url, protocols),
}) {
  const origin = canonicalBridgeOrigin(grant.identity.origin);
  const lifetime = new AbortController();
  let closed = false;
  let opening = null;
  // The issuer can mint a candidate before the bridge verifies it. Only
  // this Opening keeps using its last verified credential across an outage.
  let verified = null;
  const credential = () => ({ token: grant.token(), expiresAt: grant.expiresAt() });
  let stream = null;
  let terminal = null;
  let onLost = () => {};
  let hardTimer;
  let refreshTimer;
  let refreshing;
  let hardDeadline = Infinity;
  let wallDeadline = Infinity;
  const active = () => !closed && isCurrent() && monotonic() < hardDeadline;
  const check = () => {
    if (!active()) throw httpFailure("scope_ended");
    if (now() >= (opening ? wallDeadline : grant.expiresAt())) endOpening();
  };

  const headers = (extra = {}, hasBody = true) => {
    const value = { ...jsonHeaders, Authorization: `Bearer ${verified?.token ?? grant.token()}`, ...extra };
    if (!hasBody) delete value["Content-Type"];
    return value;
  };
  const deleteQuietly = (path, extra) => {
    try {
      const heldHeaders = headers(extra, false);
      return httpRequest((signal) => fetchImpl(origin + path, {
        method: "DELETE", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
        headers: heldHeaders, signal, cache: "no-store",
      }), { timeoutMs: 1000 }).catch(() => {});
    } catch { /* Teardown cannot restore expired authority. */ }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(hardTimer); clearTimeout(refreshTimer);
    terminal?.retire();
    voice.retire();
    const bindingClosed = stream?.close();
    const openingClosed = opening && deleteQuietly(`/v1/sessions/${segment(opening.session_id)}`, {});
    lifetime.abort(httpFailure("scope_ended"));
    verified = null;
    grant.close();
    return Promise.all([bindingClosed, openingClosed]);
  };
  const lose = (error = httpFailure("scope_ended")) => {
    if (closed) return;
    close(); onLost(error);
  };
  const resetStream = () => afterRenewalRefusal(() => {
    if (closed || !isCurrent()) return;
    // Stop local delivery now and give the bridge's DELETEs a bounded head
    // start so the replacement can use the slot the old stream held.
    void close().then(() => {
      if (isCurrent()) onLost(atStage(httpFailure("stream_reset"), "stream"));
    });
  });
  const afterRenewalRefusal = (streamLost) => {
    if (!refreshing) return streamLost();
    void refreshing.then(streamLost, (error) => {
      if (error.code === "forbidden_scope") lose(atStage(error, "renewal"));
      else streamLost();
    });
  };
  const reportStreamLoss = (error) => afterRenewalRefusal(() => lose(atStage(error, "stream")));
  const endOpening = () => {
    lose(atStage(httpFailure("scope_ended"), "grant"));
    throw httpFailure("scope_ended");
  };

  const readResponse = async (response, maxBytes, v2 = false) => {
    // An old opening and an invalid bearer have the same bridge response.
    // Retire this opening and let the saved identity obtain fresh authority.
    if (response.status === 401) {
      if (!opening) throw httpFailure("opening_refused");
      endOpening();
    }
    const value = await boundedJson(response, maxBytes);
    if (!response.ok && typeof (v2 ? value?.code : value?.error) !== "string") throw httpFailure("protocol");
    return value;
  };
  const readTaskRecord = async (response, maxBytes) => {
    const etag = response.headers.get("etag");
    if (response.status === 304) return { unchanged: true, etag };
    const body = await readResponse(response, maxBytes, true);
    return response.ok ? { task: body, etag } : body;
  };
  const json = (path, method, body, options = {}) => {
    const { signal, timeoutMs, maxBytes, extra, requestMaxBytes, read, resourceV2, applicationV2 } = {
      timeoutMs: 12000, maxBytes: LIFECYCLE_BYTES, extra: {}, requestMaxBytes: REQUEST_BYTES, read: readResponse, ...options,
    };
    check();
    if (!bridgeRequestPath(path, origin, applicationV2, resourceV2)) throw httpFailure("protocol");
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    if (encoded && new TextEncoder().encode(encoded).byteLength > requestMaxBytes) throw httpFailure("protocol");
    return httpRequest(async (requestSignal) => {
      const requestHeaders = headers(extra, encoded !== undefined);
      let response;
      try {
        response = await fetchImpl(origin + path, { method, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store",
          headers: requestHeaders, signal: requestSignal, ...withBody(encoded) });
      } catch { throw httpFailure("network", true); }
      return read(response, maxBytes);
    }, { signal: signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal, timeoutMs, isCurrent: active });
  };

  const voice = createBrowserVoiceAccess({ origin, callerOrigin, createWebSocket,
    deviceId: grant.identity.deviceId, opening: () => opening, active, check, json, now });

  const armGrant = (value, started) => {
    const serverDeadline = Date.parse(value.grant_expires_at);
    const wait = Math.min(30000 - (monotonic() - started), serverDeadline - now());
    if (!Number.isFinite(wait)) throw httpFailure("protocol");
    if (wait <= 0) endOpening();
    hardDeadline = monotonic() + wait;
    wallDeadline = now() + wait;
    clearTimeout(hardTimer); clearTimeout(refreshTimer);
    hardTimer = setTimeout(() => lose(atStage(httpFailure("scope_ended"), "deadline")), wait);
    refreshTimer = setTimeout(() => { void renewBeforeDeadline().catch((error) => lose(atStage(error, "renewal"))); }, renewalDelay(wait));
  };
  const remaining = () => hardDeadline - monotonic();
  const pause = (delay) => new Promise((resolve) => { refreshTimer = setTimeout(resolve, delay); });
  // One renewal at a time. A transient failure retries with jittered backoff
  // while the opening's existing deadline still leaves room for an attempt,
  // the last one clamped to fit; the deadline timer then ends the opening.
  // Anything else ends it now.
  const renewBeforeDeadline = async () => {
    for (let failures = 0; ; failures += 1) {
      try { return await renewOnce(); } catch (error) {
        if (!transientRenewalFailure(error)) throw error;
        const room = remaining() - RENEWAL_MIN_ATTEMPT_MS;
        if (room <= 0) return;
        await pause(Math.min(renewalRetryDelay(failures), room));
      }
    }
  };
  const renewOnce = async () => {
    const request = refresh();
    refreshing = request;
    try { return await request; }
    finally { refreshing = undefined; }
  };
  const rotation = async () => {
    if (verified.expiresAt - now() >= 60_000) return null;
    try {
      await grant.renew();
      return credential();
    } catch (error) {
      // A missing issuer route during a restart is different from a
      // missing bridge session. A refused sign-in or binding still ends it.
      if (error.status === 404 || error.code === "network" || error.code === "timeout") return null;
      throw error;
    }
  };
  const patch = async (candidate) => {
    check();
    const started = monotonic();
    const timeoutMs = Math.max(1, Math.min(RENEWAL_ATTEMPT_MS, remaining()));
    const extra = candidate ? { Authorization: `Bearer ${candidate.token}` } : {};
    const renewed = await json(`/v1/sessions/${segment(opening.session_id)}`, "PATCH", undefined, { timeoutMs, extra });
    assertLifecycle(renewed);
    if (renewed.session_id !== opening.session_id || renewed.opening_generation !== opening.opening_generation) throw httpFailure("protocol");
    if (candidate) {
      const rotated = verified.token !== candidate.token;
      verified = candidate;
      if (rotated) terminal?.retire(rotatedTerminalCredentials());
    }
    voice.renew(renewed);
    armGrant(renewed, started);
  };
  const refresh = async () => {
    check();
    const candidate = await rotation();
    try {
      await patch(candidate);
    } catch (error) {
      // The issuer can disappear between mint and verification. Only the
      // bridge can decide to continue this Opening on its previous bearer.
      if (!candidate || error.code !== "unavailable") throw error;
      await patch(null);
    }
  };

  const subscribeSse = async (heldOpening, consume) => {
    check();
    if (stream || !sameOpening(heldOpening, opening)) throw httpFailure("protocol");
    const binding = await json("/v1/subscriptions", "POST", { kind: "application" }, {
      extra: { "X-Build-Session": opening.session_id }, timeoutMs: OPEN_TIMEOUT_MS,
    });
    assertLifecycle(binding);
    const path = `/v1/subscriptions/${segment(binding.subscription_id)}/events`;
    if (typeof binding.subscription_id !== "string" || binding.opening_generation !== opening.opening_generation || binding.events_path !== path) throw httpFailure("protocol");
    const controller = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, controller.signal]);
    let resolveReady; let rejectReady;
    const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    const watch = createStreamWatch(resetStream, now);
    const stop = () => {
      if (controller.signal.aborted) return;
      watch.close();
      controller.abort();
      return deleteQuietly(`/v1/subscriptions/${segment(binding.subscription_id)}`, { "X-Build-Session": opening.session_id });
    };
    stream = { binding: binding.subscription_id, close: stop };
    const offered = heldOpening.transport?.application_events?.changed_data === true;
    const read = async () => {
      const response = await fetchImpl(origin + path, { method: "GET", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store", signal,
        headers: headers({ Accept: offered ? "text/event-stream; build-events=2" : "text/event-stream", "X-Build-Session": opening.session_id }, false) });
      if (signal.aborted) {
        void response.body?.cancel().catch(() => {});
        return;
      }
      await readTransientEvents(response, async (event) => {
        check();
        if (event.event === "hello" && event.data?.subscription_id !== binding.subscription_id) throw httpFailure("protocol");
        await consume(event);
        if (event.event === "hello") {
          if (offered && event.data.changed_data === true && typeof event.data.database_id === "string") {
            Object.assign(stream, { kind: "sse-v2", databaseId: event.data.database_id, carriedData: true });
          }
          resolveReady();
        }
      }, watch.activity, signal);
      throw httpFailure("stream_reset");
    };
    void read().catch((error) => { rejectReady(error); if (!signal.aborted && active()) reportStreamLoss(httpFailure("stream_reset")); });
    try {
      await httpRequest(() => ready, { signal, timeoutMs: OPEN_TIMEOUT_MS, isCurrent: active });
      watch.watchWake();
      return stream;
    } catch (error) { stop(); throw error; }
  };

  const requestV2 = (heldOpening, path, method = "GET", body, options = {}) => {
    check();
    if (!sameOpening(heldOpening, opening) || !path.startsWith("/v2/")) throw httpFailure("protocol");
    const extra = { "X-Build-Session": opening.session_id };
    if (options.binding) extra["X-Build-Subscription"] = options.binding;
    if (options.createOnly) extra["If-None-Match"] = "*";
    return json(path, method, body, { ...options, extra, maxBytes: RESPONSE_BYTES, read: readV2Response, applicationV2: true });
  };

  const subscribe = (heldOpening, consume) => {
    const offer = heldOpening?.transport?.application_events;
    const url = applicationSocketUrl(origin, callerOrigin);
    if (offer?.version !== 2 || offer.protocol !== APPLICATION_PROTOCOL || !url) return subscribeSse(heldOpening, consume);
    return subscribeSocket(heldOpening, consume, url, offer.changed_data === true);
  };

  const subscribeSocket = async (heldOpening, consume, url, changedData) => {
    check();
    if (stream || !sameOpening(heldOpening, opening)) throw httpFailure("protocol");
    const issue = () => requestV2(opening, "/v2/event-tickets", "POST",
      changedData ? { changed_data: true } : {}, { timeoutMs: OPEN_TIMEOUT_MS });
    const { ticket } = await issue();
    if (typeof ticket !== "string" || !terminalTicket.test(ticket)) throw httpFailure("protocol");
    try {
      stream = await httpRequest((signal) => openApplicationSocket({
        url, ticket, createWebSocket, signal, current: active,
        accept: (data) => consume({ event: applicationEventKind(data), data }),
        lost: reportStreamLoss,
        onHello: (frame) => consume({ event: "hello", data: {
          durable: false, recovery: "current_state_refresh", opening_generation: opening.opening_generation,
          bridge_epoch: opening.greeting.bridge_epoch, database_id: frame.database_id,
        } }),
      }), { signal: lifetime.signal, timeoutMs: OPEN_TIMEOUT_MS, isCurrent: active });
    } catch (error) {
      if (error.code !== "upgrade_unavailable") throw error;
      // Browser upgrades hide the HTTP response. Use a fresh authenticated
      // ticket request to rule out permission loss or an installed binding
      // whose hello never reached us before selecting SSE on this Opening.
      await issue();
      return subscribeSse(heldOpening, consume);
    }
    return stream;
  };

  // The caller verifies the answer. A 401 fails that read alone; the opening's
  // own renewal decides whether its authority has ended.
  const fetchAsset = async (heldOpening, extra, signal) => {
    check();
    if (!opening || !sameOpening(heldOpening, opening)) throw httpFailure("scope_ended");
    return fetchImpl(`${origin}/v1/assets`, { method: "GET", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store",
      signal: AbortSignal.any([lifetime.signal, signal]),
      headers: headers({ ...extra, Accept: "*/*", "X-Build-Session": opening.session_id }, false) });
  };

  const openTerminal = async (heldOpening, { signal, retry } = {}) => {
    check();
    if (!opening || !sameOpening(heldOpening, opening) || signal?.aborted) throw httpFailure("scope_ended");
    const url = terminalUrl(origin, callerOrigin);
    const explicitRetry = retry === true;
    if (terminal && !terminal.signal.aborted) return joinTerminal(terminal, signal, explicitRetry);

    const controller = new AbortController();
    const terminalSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    const attempt = {
      owner: signal,
      retry: explicitRetry,
      signal: terminalSignal,
      retire: (error = httpFailure("scope_ended")) => controller.abort(error),
    };
    const release = () => { if (terminal === attempt) terminal = null; };
    const { session_id, opening_generation } = opening;
    const epoch = terminalEpoch(opening);
    const ticketBody = { opening_generation, ...(explicitRetry && { retry: true }) };
    const issueTicket = (signal) => json("/v1/terminal-tickets", "POST", ticketBody, {
      signal, extra: { "X-Build-Session": session_id },
      read: (response, maxBytes) => readTerminalTicket(response, maxBytes, opening_generation),
    });
    terminal = attempt;
    attempt.ready = openTerminalWebSocket({
      url, issueTicket, createWebSocket, epoch,
      signal: terminalSignal, isCurrent: () => active() && terminal === attempt, onEnd: release,
      retiredError: () => controller.signal.reason || httpFailure("scope_ended"),
    }).catch((error) => { release(); throw error; });
    return attempt.ready;
  };

  return {
    identity: grant.identity,
    resourceV2: true,
    onLost: (listener) => { onLost = listener; },
    async open(apiRange) {
      if (opening) throw httpFailure("protocol");
      const started = monotonic();
      opening = await json("/v1/sessions", "POST", { api_range: apiRange }, { timeoutMs: OPEN_TIMEOUT_MS });
      assertLifecycle(opening);
      verified = credential();
      armGrant(opening, started);
      return opening;
    },
    async request(heldOpening, route, options) {
      check();
      if (!sameOpening(heldOpening, opening)) throw httpFailure("scope_ended");
      const extra = resourceHeaders(opening, options, route);
      if (route.dynamicModels) extra.Accept = dynamicModelAccept(opening, route);
      const v2 = route.v2 || route.operationId === TASK_LIST_V2;
      const detail = route.operationId === TASK_DETAIL_V2;
      return json(route.path, route.method, route.body, {
        ...options, extra, maxBytes: route.responseMaxBytes || RESPONSE_BYTES, requestMaxBytes: route.requestMaxBytes || REQUEST_BYTES,
        ...(v2 && { resourceV2: true, read: detail ? readTaskRecord : (response, limit) => readResponse(response, limit, true) }),
      });
    },
    subscribe, requestV2, openTerminal, fetchAsset, close,
    openVoice: voice.open, voiceCurrent: voice.current,
  };
}

const applicationEventKind = (data) => ["changed", "operation"].includes(data?.type) ? "v2-event" : "event";

function bridgeRequestPath(path, origin, applicationV2, resourceV2) {
  if (resourceV2) return /^\/v2\/(?:projects\/[^/?#]+\/tasks|tasks\/[^/?#]+(?:\/(?:timeline|comments))?)(?:\?[^#]*)?$/u.test(path);
  if (!applicationV2) return path.startsWith("/v1/") && !/[?#]/u.test(path);
  if (!path.startsWith("/v2/") || /[#\\]/u.test(path)) return false;
  const url = new URL(path, origin);
  return url.origin === origin && url.pathname.startsWith("/v2/");
}

function applicationSocketUrl(origin, callerOrigin) {
  try {
    const caller = new URL(canonicalBridgeOrigin(callerOrigin));
    const url = new URL("/v2/events", origin);
    if (caller.hostname === url.hostname) return null;
    url.protocol = "wss:";
    return url.href;
  } catch { return null; }
}

async function readV2Response(response, maxBytes) {
  if (response.status === 204) return null;
  const body = await boundedJson(response, maxBytes);
  if (response.ok) return body;
  throw Object.assign(httpFailure(body?.code ?? body?.error_code ?? "protocol"), {
    httpStatus: response.status, retryable: body?.retryable === true, bridgeRefusal: true,
  });
}

const transientRenewalCodes = new Set(["timeout", "network", "busy", "overloaded", "unavailable"]);
const transientRenewalFailure = (error) => error?.retryable === true || transientRenewalCodes.has(error?.code);

function renewalRetryDelay(failures) {
  const spread = 1 + RENEWAL_JITTER * (Math.random() * 2 - 1);
  return Math.round(RENEWAL_RETRY_MS * 2 ** failures * spread);
}

/** Which step ended an opening, for the connection diagnostics. */
const atStage = (error, stage) => Object.assign(error ?? httpFailure("scope_ended"), { stage: error?.stage ?? stage });

function assertLifecycle(value) {
  if (typeof value?.error !== "string") return;
  const code = value.error_code === "unsupported_version" ? "unsupported" : value.error_code;
  throw Object.assign(httpFailure(code), { bridgeRefusal: true, retryable: value.retryable === true });
}

function resourceHeaders(opening, options, route) {
  if (Object.hasOwn(options, "headers")) throw httpFailure("protocol");
  const extra = {
    "X-Build-Session": opening.session_id, "X-Build-Request-Id": options.requestId || crypto.randomUUID(),
    "X-Build-Priority": options.priority === "background" ? "background" : "user",
  };
  if (options.subscriptionId) extra["X-Build-Subscription"] = options.subscriptionId;
  if (route.operationId === TASK_DETAIL_V2 && route.params?.ifNoneMatch) {
    extra["If-None-Match"] = route.params.ifNoneMatch;
  }
  if (options.write) {
    extra["Idempotency-Key"] = options.write.operation_id;
    if (options.write.after !== undefined) extra["X-Build-After"] = JSON.stringify(options.write.after);
  }
  return extra;
}

function dynamicModelAccept(opening, route) {
  if (route.operationId !== "models_list" || route.method !== "GET" || route.path !== "/v1/models" || route.body !== undefined) {
    throw httpFailure("protocol");
  }
  if (!advertisesDynamicModels(opening.greeting)) throw httpFailure("unsupported");
  return "application/json; build-model-catalog=dynamic";
}

function terminalEpoch(opening) {
  const epoch = opening.greeting?.bridge_epoch;
  if (typeof epoch !== "string" || !epoch) throw httpFailure("protocol");
  return epoch;
}

function joinTerminal(attempt, signal, retry) {
  if (attempt.owner !== signal || attempt.retry !== retry) throw httpFailure("busy");
  return attempt.ready;
}

function terminalUrl(origin, callerOrigin) {
  let caller;
  try { caller = new URL(canonicalBridgeOrigin(callerOrigin)); } catch { throw forbiddenTerminalOrigin("Browser terminals require an HTTPS app origin."); }
  const url = new URL("/v1/terminal", origin);
  if (caller.hostname === url.hostname) {
    throw forbiddenTerminalOrigin("Browser terminals require the app and HTTPS bridge to use different hostnames.");
  }
  url.protocol = "wss:";
  return url.href;
}

function forbiddenTerminalOrigin(message) {
  return Object.assign(httpFailure("origin_forbidden"), {
    message, retryable: false,
  });
}

// 32 bytes leave two zero pad bits in the final base64url character.
const terminalTicket = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;
const ticketRefusals = new Set(["invalid_credential", "forbidden_scope", "overloaded", "origin_forbidden", "authority_mismatch"]);
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;

async function readTerminalTicket(response, maxBytes, generation) {
  const body = await boundedJson(response, maxBytes);
  if (response.status !== 201) throw ticketFailure(response.status, body);
  const expiresAt = ticketExpiry(body?.expires_at);
  if (!Number.isFinite(expiresAt) || body.opening_generation !== generation
    || typeof body.ticket !== "string" || !terminalTicket.test(body.ticket)) throw httpFailure("protocol");
  return { token: body.ticket };
}

function ticketExpiry(timestamp) {
  if (typeof timestamp !== "string" || !utcTimestamp.test(timestamp)) return NaN;
  return Date.parse(timestamp);
}

function ticketFailure(status, body) {
  if (status >= 200 && status < 300) return httpFailure("protocol");
  const code = ticketFailureCode(status, body?.error_code);
  const error = httpFailure(code);
  error.message = ticketFailureMessage(status, code) || error.message;
  error.httpStatus = status;
  error.retryable = (status === 429 || status >= 500) && body?.retryable === true;
  return error;
}

function ticketFailureCode(status, code) {
  if (status === 409 && code === "snapshot_write_timeout") return code;
  return ticketRefusals.has(code) ? code : "protocol";
}

function ticketFailureMessage(status, code) {
  if (status === 429) return "Terminal connection limit reached";
  if (status === 401) return httpFailure("authentication").message;
  if (code === "forbidden_scope") return "This device grant does not allow terminal access.";
}

function rotatedTerminalCredentials() {
  return Object.assign(new Error("Terminal credentials changed."), {
    code: "credentials_rotated", error_code: "credentials_rotated", retryable: true, uncertain: false,
  });
}
