// How a peer's voice messages are written: sealed, or under DTLS alone
// (bridge/src/rtc/voice/wire.rs is the other end).
//
// Everything that decides who may talk stays sealed under the app session's key.
// This end speaks plain frames from its proof, when the proof asks for them, to
// its own end message. The bridge does from its sealed acceptance of that proof
// to its own. Which form comes next is always known from what was said before:
// nothing is ever read both ways, and a message in the wrong form throws.

import { createClearCodec, DTLS_JSON_PROTOCOL } from "./peerBinding.js";

/** Sealing turns two bytes of a voice frame into about three on the wire. */
const SEALED_SHARE = 2 / 3;
const isEnd = (message) => message.domain === "voice_end_v1";

/**
 * @param sealed `seal(message)` to an envelope and `open(envelope)` back, both
 *   async, under the session this peer carries.
 */
export function createPeerVoiceCodec(sealed) {
  let outgoing = null;
  let incoming = null;
  /** The proof that asked for plain frames and has no answer yet. */
  let asked = null;

  function proved({ domain, attempt, challenge, payload_protocol }) {
    if (domain !== "voice_proof_v1" || !payload_protocol) return;
    outgoing = createClearCodec(challenge);
    asked = { attempt, challenge, payload_protocol };
  }

  function writePlain(message) {
    const frame = outgoing.encode(message);
    if (isEnd(message)) outgoing = null;
    return frame;
  }

  function readPlain(frame) {
    const { frame_type, payload } = incoming.decode(frame);
    if (frame_type !== "data") throw new Error("a voice channel has no close frame");
    if (isEnd(payload)) incoming = null;
    return payload;
  }

  /** The bridge's answer to a proof that asked for plain frames: its acceptance
   * of exactly that, or its end. Carrying on sealed is neither. */
  function answered(message) {
    const { attempt, challenge, payload_protocol } = asked;
    const accepts = message.domain === "voice_accepted_v1" && message.payload_protocol === payload_protocol;
    if (message.attempt !== attempt || !(accepts || isEnd(message))) throw new Error("not an answer to the proof");
    if (accepts) incoming = createClearCodec(challenge);
    asked = null;
  }

  return {
    /** Get `message` ready. Resolves to the function that writes it, which must
     *  be called only when the result is sent at once: plain frames are counted. */
    async prepare(message) {
      if (outgoing) return () => writePlain(message);
      const envelope = await sealed.seal(message);
      return () => { proved(message); return envelope; };
    },
    async open(wire) {
      if (incoming) return readPlain(wire);
      const message = await sealed.open(wire);
      if (asked) answered(message);
      return message;
    },
    /** Whether the bridge still waits for this end's own end message. */
    owesEnd: () => outgoing !== null,
    /** The share of bytes on the wire that are the message itself. */
    messageShare: () => (outgoing ? 1 : SEALED_SHARE),
  };
}

/** The plain form `descriptor` offers that this app also speaks, if any. */
export const plainVoiceProtocol = (descriptor) =>
  (Array.isArray(descriptor?.payload_protocols) && descriptor.payload_protocols.includes(DTLS_JSON_PROTOCOL) ? DTLS_JSON_PROTOCOL : undefined);
