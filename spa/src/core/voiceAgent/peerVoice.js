import { randomPeerToken } from "../peerBinding.js";
import { VOICE_PROTOCOL } from "./descriptor.js";
import { voicePeerEndCode } from "./status.js";
import { attachVoiceSocket } from "./wss.js";

const HANDSHAKE_MS = 5000;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/** One voice session's share of a peer's voice line, as the WebSocket the voice
 * protocol expects. The line stays for the next session. */
class PeerVoiceSocket extends EventTarget {
  protocol = VOICE_PROTOCOL;
  extensions = "";
  readyState = 1;
  /** Why the bridge ended the session, when it said. */
  refusal = null;
  #line;
  #attempt;
  #release;
  #challenge = Promise.withResolvers();
  #receive = {
    voice_challenge_v1: (message) => this.#challenge.resolve(message),
    voice_frame_v1: ({ frame }) => this.dispatchEvent(new MessageEvent("message", { data: encoder.encode(frame).buffer })),
    voice_ping_v1: () => this.#say("voice_pong_v1"),
    voice_end_v1: ({ code }) => { this.refusal = voicePeerEndCode(code); this.#lost(); },
  };

  constructor(line, attempt) {
    super();
    this.#line = line;
    this.#attempt = attempt;
    this.#challenge.promise.catch(() => {});
    this.#release = line.read({
      message: (message) => { if (message.attempt === attempt) this.#receive[message.domain]?.(message); },
      closed: () => this.#lost(),
    });
  }

  get bufferedAmount() { return this.#line.bufferedAmount(); }

  /** Ask for this session's one-use challenge. */
  begin() {
    this.#say("voice_begin_v1");
    return this.#challenge.promise;
  }

  prove(proof) { this.#say("voice_proof_v1", proof); }

  send(bytes) { this.#say("voice_frame_v1", { frame: decoder.decode(bytes) }); }

  /** Let a final diagnostic finish sealing ahead of the end message. Ordinary
   * frames are still dropped on close, so a busy line cannot send this one. */
  sendBeforeClose(bytes) {
    if (this.readyState !== 1 || this.bufferedAmount !== 0) return false;
    this.#line.send({ domain: "voice_frame_v1", attempt: this.#attempt, frame: decoder.decode(bytes) });
    return true;
  }

  close() {
    if (this.#end()) this.#line.send({ domain: "voice_end_v1", attempt: this.#attempt });
  }

  #say(domain, fields) {
    this.#line.send({ domain, attempt: this.#attempt, ...fields }, () => this.readyState === 1);
  }

  #lost() {
    if (this.#end()) this.dispatchEvent(new CustomEvent("close", { detail: this.refusal }));
  }

  #end() {
    if (this.readyState !== 1) return false;
    this.readyState = 3;
    this.#release();
    this.#challenge.reject(new Error("connection_lost"));
    return true;
  }
}

/** `work`'s answer, unless the session is stopped or the bridge is too slow. */
function handshaken(work, signal) {
  const stopped = Promise.withResolvers();
  const abort = () => stopped.reject(new Error("scope_ended"));
  const timer = setTimeout(() => stopped.reject(new Error("connection_lost")), HANDSHAKE_MS);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  return Promise.race([work, stopped.promise]).finally(() => {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  });
}

/** Open one voice session over `line`. Being on this peer grants nothing: the
 * bridge's challenge is answered with everything the session is for, naming the
 * bridge process this page was greeted by. */
export async function openPeerVoice({ line, deviceId, sessionId, bridgeEpoch, signal, isCurrent, tools, selection, payloadProtocol, ...session }) {
  const socket = new PeerVoiceSocket(line, randomPeerToken());
  try {
    const { challenge, bridge_epoch, peer } = await handshaken(line.opened().then(() => socket.begin()), signal);
    if (!isCurrent() || bridge_epoch !== bridgeEpoch) throw new Error("scope_ended");
    socket.prove({ role: "voice", device_id: deviceId, session_id: sessionId, bridge_epoch, challenge, peer, ...selection,
      ...(tools && { tools }), ...(payloadProtocol && { payload_protocol: payloadProtocol }) });
    return await attachVoiceSocket(socket, { signal, isCurrent, tools, selection, ...session, localDebug: selection?.local_debug === true });
  } catch (error) {
    socket.close();
    throw socket.refusal ? new Error(socket.refusal) : error;
  }
}
