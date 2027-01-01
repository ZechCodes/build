// The bridge's end of a peer's voice channel (bridge/src/rtc/voice.rs), for
// tests of the browser's end: it seals and opens with the real session codec,
// and reads and writes plain frames between the messages that start and end them.

import { vi } from "vitest";
import * as transport from "@build/secure-transport";
import { createReassembler, splitEnvelope } from "../src/core/chunk.js";
import { createClearCodec } from "../src/core/peerBinding.js";

export const BRIDGE_EPOCH = "bridge-epoch-1";
export const STREAM = "c95a77b5-fe48-4e52-820e-0e11c58acb01";
export const CHALLENGE = { challenge: `${"C".repeat(42)}A`, bridge_epoch: BRIDGE_EPOCH, peer: "P".repeat(43) };
export const voiceFrame = (seq, body) => ({ v: 1, stream: STREAM, seq, ...body });

class VoiceChannel extends EventTarget {
  readyState = "connecting";
  bufferedAmount = 0;
  sent = [];
  open() { this.readyState = "open"; this.dispatchEvent(new Event("open")); }
  send(text) {
    if (this.readyState !== "open") throw new Error("InvalidStateError");
    this.sent.push(text);
  }
  close() {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.dispatchEvent(new Event("close"));
  }
  receive(text) { this.dispatchEvent(new MessageEvent("message", { data: text })); }
}

/** A peer link as a session's voice sees one, and the bridge behind it. */
export function voicePeer({ sessionId, sessionKeyB64 }) {
  const watchers = new Set();
  let recovering = false;
  let read = 0;
  const heard = [];
  const reassembler = createReassembler();
  const plain = { heard: null, said: null, challenge: null };
  const isEnd = ({ domain }) => domain === "voice_end_v1";
  async function open(wire) {
    if (plain.heard) {
      const { frame_type, payload } = plain.heard.decode(wire);
      if (isEnd(payload)) plain.heard = null;
      return { plain: true, frame_type, payload };
    }
    const { sender, frame_type, payload } = await transport.decryptEnvelope({ sessionKeyB64, envelope: wire });
    if (payload.payload_protocol) {
      plain.challenge = payload.challenge;
      plain.heard = createClearCodec(payload.challenge);
    }
    return { route: wire.route_to, sender, frame_type, payload };
  }
  const peer = {
    channels: [],
    channel: () => peer.channels.at(-1),
    link: {
      voiceChannel: vi.fn(() => {
        const channel = new VoiceChannel();
        peer.channels.push(channel);
        return channel;
      }),
      recovery: { snapshot: () => ({ recovering }), subscribe: (listener) => watchers.add(listener) },
    },
    recover(next) {
      recovering = next;
      for (const listener of watchers) listener({ recovering });
    },
    async seal(payload, { sender = "device", key = sessionKeyB64, session = sessionId } = {}) {
      return JSON.stringify(await transport.encryptFrame({
        sessionKeyB64: key, outerFields: { session_id: session, route_to: `session:${session}` },
        frameFields: { frame_type: "data", sender, payload },
      }));
    },
    /** The next message as this bridge would write it. */
    async write(payload, options) {
      if (!plain.said) {
        const sealed = await peer.seal(payload, options);
        if (payload.domain === "voice_accepted_v1") plain.said = createClearCodec(plain.challenge);
        return sealed;
      }
      const frame = plain.said.encode(payload);
      if (isEnd(payload)) plain.said = null;
      return JSON.stringify(frame);
    },
    async say(payload, options) {
      for (const part of splitEnvelope(await peer.write(payload, options))) peer.channel().receive(part);
    },
    /** Every message the browser has sent, opened. */
    async heard() {
      const { sent } = peer.channel();
      for (; read < sent.length; read += 1) {
        const text = reassembler.accept(sent[read]);
        if (text === null) continue;
        heard.push(await open(JSON.parse(text)));
      }
      return heard;
    },
    /** The first message of `domain` at or after `from`. */
    waitFor: (domain, from = 0) => vi.waitFor(async () => {
      const found = (await peer.heard()).slice(from).find(({ payload }) => payload.domain === domain);
      if (!found) throw new Error(`no ${domain} yet`);
      return found.payload;
    }),
  };
  return peer;
}
