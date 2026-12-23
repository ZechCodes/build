import { voiceProofBrowser } from "../../config.js";
import { httpFailure } from "../httpEndpoint.js";
import { boundedJson } from "../httpFetch.js";
import { voiceOpeningSupport, voiceWebSocketUrl } from "./descriptor.js";

const canonicalTicket = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;
const ticketErrors = new Map([
  [401, "authentication"], [403, "voice_forbidden"], [409, "busy"], [429, "busy"], [503, "busy"],
]);

async function readVoiceTicket(response, maxBytes, generation, now) {
  if (response.status !== 201) throw httpFailure(ticketErrors.get(response.status) ?? "protocol");
  const body = await boundedJson(response, maxBytes);
  const expiry = typeof body?.expires_at === "string" && utcTimestamp.test(body.expires_at) ? Date.parse(body.expires_at) : NaN;
  if (!(expiry > now()) || body.opening_generation !== generation || typeof body.ticket !== "string" || !canonicalTicket.test(body.ticket)) {
    throw httpFailure("protocol");
  }
  return body.ticket;
}

/** Retire only this endpoint's voice attempt. Its Application SSE and
 * terminal bindings are managed independently by the HTTP endpoint. */
export function createBrowserVoiceAccess({
  origin, callerOrigin, createWebSocket, deviceId, opening, active, check, json, now,
}) {
  let voice;
  let retired = false;
  let url;
  const eligible = () => {
    if (url === undefined) {
      try { url = voiceWebSocketUrl(origin, callerOrigin); } catch { url = null; }
    }
    return Boolean(url);
  };
  const retire = () => voice?.abort(httpFailure("scope_ended"));
  const current = (held) => voiceProofBrowser() && active() && !retired
    && held === opening() && Boolean(voiceOpeningSupport(held)) && eligible();

  async function open(held, options) {
    check();
    options.signal?.throwIfAborted();
    if (deviceId !== options.deviceId || !current(held)) throw httpFailure("voice_unavailable");
    if (voice) throw httpFailure("busy");
    const attempt = new AbortController();
    voice = attempt;
    const signal = options.signal ? AbortSignal.any([attempt.signal, options.signal]) : attempt.signal;
    const release = () => { if (voice === attempt) voice = null; };
    signal.addEventListener("abort", release, { once: true });
    const isCurrent = () => voice === attempt && current(held) && (options.isCurrent?.() ?? true);
    try {
      return await dial(held, options, { signal, isCurrent, release });
    } catch (error) {
      release(); throw error;
    }
  }

  async function dial(held, { onAudio, onCut, onEnd, tools, onToolCall, onToolRetired }, { signal, isCurrent, release }) {
    const { openVoiceWebSocket } = await import("./wss.js");
    if (!isCurrent()) throw httpFailure("scope_ended");
    const { session_id, opening_generation } = held;
    const enabledTools = voiceOpeningSupport(held)?.tools && tools?.length ? tools : undefined;
    const issueTicket = (requestSignal) => {
      if (!isCurrent()) throw httpFailure("scope_ended");
      return json("/v1/voice-tickets", "POST", { opening_generation, ...(enabledTools && { tools: enabledTools }) }, {
        signal: requestSignal, timeoutMs: 5000, extra: { "X-Build-Session": session_id },
        read: (response, maxBytes) => readVoiceTicket(response, maxBytes, opening_generation, now),
      });
    };
    return openVoiceWebSocket({ url, issueTicket, createWebSocket, signal, isCurrent, onAudio, onCut, tools: enabledTools, onToolCall, onToolRetired,
      onEnd: (code) => { release(); onEnd?.(code); } });
  }

  function renew(renewed) {
    const initial = voiceOpeningSupport(opening());
    if (!initial || voiceOpeningSupport(renewed)?.model === initial.model
      && renewed.greeting.bridge_epoch === opening().greeting.bridge_epoch) return;
    retired = true;
    retire();
  }

  return { current, open, retire, renew };
}
