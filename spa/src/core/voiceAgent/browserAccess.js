import { loadVoiceSocket } from "../appChunks.js";
import { voiceProofBrowser } from "../../config.js";
import { httpFailure } from "../httpEndpoint.js";
import { voiceSelectionFields } from "./serviceIdentity.js";
import { voiceConflictCode } from "./status.js";
import { boundedJson } from "../httpFetch.js";
import { sameVoiceSupport, supportedVoice, voiceOpeningSupport, voiceWebSocketUrl } from "./descriptor.js";

const canonicalTicket = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;
const validTakeover = (value) => value == null || typeof value === "string" && canonicalTicket.test(value);
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;
const ticketErrors = new Map([
  [401, "authentication"], [403, "voice_forbidden"], [429, "busy"], [503, "busy"],
]);

function validToken(body, field, generation, now) {
  const expiry = typeof body?.expires_at === "string" && utcTimestamp.test(body.expires_at) ? Date.parse(body.expires_at) : NaN;
  const token = body?.[field];
  return expiry > now() && body.opening_generation === generation && typeof token === "string" && canonicalTicket.test(token);
}

async function readVoiceConflict(response, maxBytes, generation, now) {
  const body = await boundedJson(response, maxBytes).catch(() => null);
  if (body?.error_code === "takeover_available") {
    if (!validToken(body, "takeover", generation, now)) throw httpFailure("protocol");
    throw Object.assign(httpFailure("takeover_available"), { takeover: body.takeover });
  }
  throw httpFailure(voiceConflictCode(body?.error_code));
}

async function readVoiceTicket(response, maxBytes, generation, now) {
  if (response.status === 409) return readVoiceConflict(response, maxBytes, generation, now);
  if (response.status !== 201) throw httpFailure(ticketErrors.get(response.status) ?? "protocol");
  const body = await boundedJson(response, maxBytes);
  if (!validToken(body, "ticket", generation, now)) throw httpFailure("protocol");
  return body.ticket;
}

/** Retire only this endpoint's voice attempt. Its Application SSE and
 * terminal bindings are managed independently by the HTTP endpoint. */
export function createBrowserVoiceAccess({
  origin, callerOrigin, createWebSocket, deviceId, opening, active, check, json, now,
}) {
  let voice;
  const retired = new Set();
  let url;
  const eligible = () => {
    if (url === undefined) {
      try { url = voiceWebSocketUrl(origin, callerOrigin); } catch { url = null; }
    }
    return Boolean(url);
  };
  const retire = () => voice?.abort(httpFailure("scope_ended"));
  const current = (held, bound) => {
    const support = voiceOpeningSupport(held);
    if (!voiceProofBrowser() || !active() || held !== opening() || !support || !eligible()) return false;
    const offered = support.services === true;
    return bound === undefined ? !retired.has(offered) : !retired.has(bound) && (bound || !offered);
  };

  async function open(held, options) {
    check();
    options.signal?.throwIfAborted();
    const bound = Boolean(options.selection);
    if (deviceId !== options.deviceId || !current(held, bound)) throw httpFailure("voice_unavailable");
    if (voice) throw httpFailure("busy");
    const attempt = new AbortController();
    attempt.bound = bound;
    voice = attempt;
    const signal = options.signal ? AbortSignal.any([attempt.signal, options.signal]) : attempt.signal;
    const release = () => { if (voice === attempt) voice = null; };
    signal.addEventListener("abort", release, { once: true });
    const isCurrent = () => voice === attempt && current(held, bound) && (options.isCurrent?.() ?? true);
    try {
      return await dial(held, options, { signal, isCurrent, release });
    } catch (error) {
      release(); throw error;
    }
  }

  async function dial(held, { takeover, onEnd, tools, startingMap, readStartingMap, selection, localDebug, ...events }, { signal, isCurrent, release }) {
    const { openVoiceWebSocket } = await loadVoiceSocket();
    if (!isCurrent()) throw httpFailure("scope_ended");
    if (!validTakeover(takeover)) {
      throw httpFailure("takeover_stale");
    }
    const { session_id, opening_generation } = held;
    const support = voiceOpeningSupport(held);
    const supported = supportedVoice(support, { tools, startingMap, readStartingMap, selection });
    const request = { opening_generation, takeover: takeover ?? undefined, tools: supported.tools,
      ...voiceSelectionFields(selection, support, localDebug) };
    const issueTicket = (requestSignal) => {
      if (!isCurrent()) throw httpFailure("scope_ended");
      return json("/v1/voice-tickets", "POST", request, {
        signal: requestSignal, timeoutMs: 5000, extra: { "X-Build-Session": session_id },
        read: (response, maxBytes) => readVoiceTicket(response, maxBytes, opening_generation, now),
      });
    };
    return openVoiceWebSocket({ ...events, url, issueTicket, createWebSocket, signal, isCurrent, ...supported,
      localDebug: request.local_debug === true,
      onEnd: (code) => { release(); onEnd?.(code); } });
  }

  function renew(renewed) {
    const held = opening();
    const initial = voiceOpeningSupport(held);
    if (!initial) return;
    const next = voiceOpeningSupport(renewed);
    const sameProcess = renewed.greeting.bridge_epoch === held.greeting.bridge_epoch;
    for (const bound of [false, true]) {
      if (!sameProcess || !sameVoiceSupport(next, initial, bound)) retired.add(bound);
    }
    if (voice && retired.has(voice.bound)) retire();
  }

  return { current, open, retire, renew };
}
