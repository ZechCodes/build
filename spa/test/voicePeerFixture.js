// The bridge's end of a peer's voice channel (bridge/src/rtc/voice.rs), for
// tests of the browser's end: it seals and opens with the real session codec.

import { vi } from "vitest";
import * as transport from "@build/secure-transport";
import { createReassembler, splitEnvelope } from "../src/core/chunk.js";

export const BRIDGE_EPOCH = "bridge-epoch-1";
export const STREAM = "c95a77b5-fe48-4e52-820e-0e11c58acb01";
export const CHALLENGE = { challenge: "C".repeat(43), bridge_epoch: BRIDGE_EPOCH, peer: "P".repeat(43) };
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
    async say(payload, options) {
      for (const part of splitEnvelope(await peer.seal(payload, options))) peer.channel().receive(part);
    },
    /** Every message the browser has sent, opened. */
    async heard() {
      const { sent } = peer.channel();
      for (; read < sent.length; read += 1) {
        const text = reassembler.accept(sent[read]);
        if (text === null) continue;
        const envelope = JSON.parse(text);
        const { sender, frame_type, payload } = await transport.decryptEnvelope({ sessionKeyB64, envelope });
        heard.push({ route: envelope.route_to, sender, frame_type, payload });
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
