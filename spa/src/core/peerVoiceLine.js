// The browser's end of a peer's voice channel: sealed messages in order, in
// both directions (bridge/src/rtc/voice.rs is the other end).
//
// It belongs to the channel and outlives any one voice session on it, because
// the order of what is being sealed and a message part received both do.
// Anything it cannot read closes the channel, which only voice uses.

import { createReassembler, splitEnvelope } from "./chunk.js";

/** The bridge holds a voice message to the same size. */
const MESSAGE_BYTES = 64 * 1024;
/** How much may wait to be opened before this tab is too slow for voice. */
const UNREAD_CHARACTERS = 256 * 1024;
/** Sealing turns two bytes of a voice frame into about three on the wire. */
const SEALED_SHARE = 2 / 3;

/** Work done one piece at a time, in the order given. */
function createQueue(onFailure) {
  let tail = Promise.resolve();
  let waiting = 0;
  return {
    waiting: () => waiting,
    add(size, work) {
      waiting += size;
      tail = tail.then(work).catch(onFailure).finally(() => { waiting -= size; });
    },
  };
}

/**
 * @param channel the negotiated voice DataChannel, open or opening.
 * @param codec `seal(message)` to an envelope and `open(envelope)` back, both
 *   async, under the session this peer carries.
 */
export function createPeerVoiceLine({ channel, codec }) {
  const reassembler = createReassembler(MESSAGE_BYTES);
  const readers = new Set();
  const opened = Promise.withResolvers();
  opened.promise.catch(() => {});
  let closed = false;

  function close() {
    if (closed) return;
    closed = true;
    opened.reject(new Error("connection_lost"));
    for (const reader of [...readers]) reader.closed();
    readers.clear();
    channel.close();
  }

  const outbound = createQueue(close);
  const inbound = createQueue(close);
  const live = () => !closed && channel.readyState === "open";

  function receive({ data }) {
    if (closed) return;
    let text;
    try { text = reassembler.accept(data); } catch { return close(); }
    if (text === null) return;
    if (inbound.waiting() + text.length > UNREAD_CHARACTERS) return close();
    inbound.add(text.length, async () => {
      const message = await codec.open(JSON.parse(text));
      if (closed) return;
      for (const reader of [...readers]) reader.message(message);
    });
  }

  channel.addEventListener("open", () => opened.resolve());
  channel.addEventListener("message", receive);
  channel.addEventListener("close", close);
  channel.addEventListener("error", close);
  if (channel.readyState === "open") opened.resolve();

  return {
    opened: () => opened.promise,
    usable: () => !closed,
    /** Hear every message, `message(value)`, and the channel's end, `closed()`.
     *  Returns the unsubscribe. */
    read(reader) {
      readers.add(reader);
      return () => readers.delete(reader);
    },
    /** Seal and send after everything already given. `wanted` is asked again
     *  once it is sealed, so what was cut in between never leaves. */
    send(message, wanted = () => true) {
      outbound.add(JSON.stringify(message).length, async () => {
        if (!live() || !wanted()) return;
        const envelope = JSON.stringify(await codec.seal(message));
        if (!live() || !wanted()) return;
        for (const part of splitEnvelope(envelope)) channel.send(part);
      });
    },
    /** What has not left yet, in the bytes of the messages themselves. */
    bufferedAmount: () => outbound.waiting() + Math.ceil(channel.bufferedAmount * SEALED_SHARE),
    close,
  };
}
