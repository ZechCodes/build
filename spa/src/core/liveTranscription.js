// A recording uses one device and one ordered stream. Any failure gives up
// the preview, never the MediaRecorder file used for a whole-recording retry.
import { dictationCapture } from "./dictationCapture.js";

const MAX_PENDING = 8; // two seconds of 250 ms blocks
const RPC_MS = 4000;
const SETTLE_MS = 16_000;
const poll = () => new Promise((resolve) => setTimeout(resolve, 200));

export function streamTranscription(call, show, prepare = dictationCapture) {
  let capture, session, sending;
  let ended = false;
  let disconnected = false;
  let bytes = 0;
  let pending = 0;
  let sequence = 0;
  function cancelRemote() {
    if (session) void call("transcription.live_cancel", session).catch(() => {});
    session = null;
  }

  // Keep metering the microphone when only the connection failed.
  function disconnect() {
    if (!ended && !disconnected) show({ interrupted: true });
    disconnected = true;
    cancelRemote();
  }

  function cancel() {
    if (ended) return;
    ended = true;
    capture?.close();
    cancelRemote();
    globalThis.removeEventListener?.("pagehide", cancel);
  }

  async function open() {
    const { session_id } = await call("transcription.live_start", {}, RPC_MS);
    if (!session_id) return disconnect();
    session = { session_id };
    if (ended || disconnected) cancelRemote();
  }

  function append(audio_b64, finish) {
    return call("transcription.live_append", { ...session, sequence: sequence++, audio_b64, finish }, RPC_MS);
  }

  function send(buffer, level) {
    if (ended) return;
    show({ level });
    if (disconnected) return;
    if (++pending > MAX_PENDING) return disconnect();
    bytes += buffer.byteLength;
    sending = sending.then(async () => {
      if (ended || disconnected) return;
      const words = await append(btoa(String.fromCharCode(...new Uint8Array(buffer))), false);
      pending--;
      if (!ended && !disconnected) show(words);
    }).catch(disconnect);
  }

  async function finish(durationMs) {
    if (ended || disconnected) return "";
    await capture.finish();
    capture.close();
    // 32 bytes/ms at 16 kHz. Allow one block of timing jitter but never
    // settle a truncated stream when the recorder has the missing audio.
    if (ended || disconnected || bytes / 32 + 250 < durationMs) return "";
    await sending;
    if (ended || disconnected || !sequence) return "";
    return settled();
  }

  async function settled() {
    const until = performance.now() + SETTLE_MS;
    let words = await append("", true);
    while (!ended && !words.done && performance.now() < until) {
      show(words);
      await poll();
      if (!ended) words = await call("transcription.live_status", session, RPC_MS);
    }
    if (ended || !words.done) return "";
    session = null; // the terminal result already freed it
    return words.settled;
  }

  try {
    capture = prepare(send, () => { disconnect(); cancel(); });
  } catch {
    return null; // no usable Web Audio context
  }
  if (!capture) return null;
  globalThis.addEventListener?.("pagehide", cancel);
  return {
    start(stream) {
      if (ended) return;
      sending = open().catch(disconnect);
      capture.start(stream);
    },
    finish: (durationMs) => finish(durationMs).catch(() => "").finally(cancel),
    cancel,
  };
}
