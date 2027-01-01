import { loadVoiceSocket } from "./appChunks.js";
import { nativeVoiceApi, voiceProofBrowser } from "../config.js";
import { voiceSelectionFields } from "./voiceAgent/serviceIdentity.js";
import { httpFailure } from "./httpEndpoint.js";
import { supportedVoice, VOICE_PROTOCOL, voiceOpeningSupport } from "./voiceAgent/descriptor.js";

function voiceValue(envelope) {
  if (envelope?.ok === true) return;
  const { code = "protocol", takeover } = envelope?.error ?? {};
  throw Object.assign(httpFailure(code), takeover && { takeover });
}

/** The voice socket the desktop app holds, in the shape of a browser one.
 * Its owner gives it messages only after `start`, so none is lost between the
 * app opening voice and the page listening. */
class NativeVoiceSocket extends EventTarget {
  protocol = VOICE_PROTOCOL;
  extensions = "";
  readyState = 1;
  bufferedAmount = 0;
  closeCode = "connection_lost";
  #api;
  #id = crypto.randomUUID();
  #early = [];
  #stopEvents;

  constructor(api) {
    super();
    this.#api = api;
    this.#stopEvents = api.onVoiceEvent((event) => {
      if (event?.voice !== this.#id) return;
      if (this.#early) this.#early.push(event);
      else this.#receive(event);
    });
  }

  async open(handle, body) {
    voiceValue(await this.#api.voiceOpen(handle, this.#id, body));
  }

  start() {
    const early = this.#early;
    this.#early = null;
    for (const event of early) this.#receive(event);
  }

  send(bytes) {
    this.bufferedAmount += bytes.byteLength;
    this.#settle(() => this.#api.voiceSend(this.#id, bytes)).then(() => { this.bufferedAmount -= bytes.byteLength; });
  }

  close() {
    if (!this.#retire()) return;
    try { void Promise.resolve(this.#api.voiceClose(this.#id)).catch(() => {}); } catch { /* The app may already be gone. */ }
  }

  #receive(event) {
    if (this.readyState !== 1) return;
    if (event.type === "close") return this.#lose(event.code);
    this.dispatchEvent(new MessageEvent("message", { data: Uint8Array.from(event.data).buffer }));
    if (this.readyState === 1) void this.#settle(() => this.#api.voiceConsume(this.#id, event.sequence));
  }

  // The app sends the reason it ended voice ahead of refusing the calls that
  // were still waiting, so a refusal on its own is a lost connection.
  async #settle(request) {
    try { voiceValue(await request()); } catch { this.#lose(this.closeCode); }
  }

  #lose(code) {
    this.closeCode = code;
    if (this.#retire()) this.dispatchEvent(new Event("close"));
  }

  #retire() {
    if (this.readyState !== 1) return false;
    this.readyState = 3;
    this.#stopEvents();
    return true;
  }
}

function voiceRequest({ opening_generation }, { tools }, { takeover }, selection) {
  return {
    opening_generation, ...selection,
    ...(takeover != null && { takeover }),
    ...(tools && { tools }),
  };
}

/** Voice through the desktop app. The app owns the ticket, the socket and its
 * certificate checks; ending voice leaves the endpoint's other streams alone. */
export function createDesktopVoiceAccess({ api, identity, current: endpointCurrent }) {
  if (!nativeVoiceApi(api)) return null;
  let opening;
  let retired = false;
  let voice = null;
  const current = (held) => voiceProofBrowser() && endpointCurrent() && !retired
    && held === opening && Boolean(voiceOpeningSupport(held));

  async function open(held, options) {
    options.signal?.throwIfAborted();
    if (identity.deviceId !== options.deviceId || !current(held)) throw httpFailure("voice_unavailable");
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
      release();
      if (error.code === "voice_unavailable") retired = true;
      throw error;
    }
  }

  async function dial(held, options, { signal, isCurrent, release }) {
    const { attachVoiceSocket } = await loadVoiceSocket();
    if (!isCurrent()) throw httpFailure("scope_ended");
    const support = voiceOpeningSupport(held);
    const selected = voiceSelectionFields(options.selection, api.voiceServiceSelection === 1 ? support : { model: support?.model },
      api.voiceDebug === 1 && options.localDebug);
    const supported = supportedVoice(support, options);
    const request = voiceRequest(held, supported, options, selected);
    const socket = new NativeVoiceSocket(api);
    const abandon = () => socket.close();
    signal.addEventListener("abort", abandon, { once: true });
    const reason = (code) => code === "connection_lost" ? socket.closeCode : code;
    try {
      await socket.open(identity.handle, request);
      if (!isCurrent()) throw httpFailure("scope_ended");
      const { onAudio, onCut, onEnd, onVoiceTurn, onInputLoss, onToolCall, onToolRetired, onResultsTooLong, onIgnored, onSpeechResumed, onSpeechMissed } = options;
      const ready = attachVoiceSocket(socket, {
        signal, isCurrent, onAudio, onCut, onVoiceTurn, onInputLoss, onToolCall, onToolRetired, onResultsTooLong, onIgnored, onSpeechResumed, onSpeechMissed, ...supported,
        localDebug: selected.local_debug === true,
        voiceMode: options.voiceMode,
        onEnd: (code) => { release(); onEnd?.(reason(code)); },
      });
      socket.start();
      return await ready;
    } catch (error) {
      socket.close();
      throw error.code ? error : httpFailure(reason(error.message));
    } finally {
      signal.removeEventListener("abort", abandon);
    }
  }

  return {
    current, open,
    bind(value) { opening = value; },
    close: () => voice?.abort(httpFailure("scope_ended")),
  };
}
