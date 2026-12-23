import { VOICE_PROTOCOL } from "./descriptor.js";

const FRAME_BYTES = 16 * 1024;
const SEND_BYTES = 12 * 1024;
const CONTROL_BYTES = 1024;
const BLOCK_SAMPLES = 960;
// Match the audio graph's 440 ms playback queue.
const WORKLET_BLOCKS = 11;
const MEDIA_STALL_MS = 1000;
const LEASE_MS = 6000;
const DROPPED_MEDIA = Symbol("dropped voice input");
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const ticketShape = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;
const failures = new Set(["busy", "provider_unavailable", "model_not_ready", "slow_peer"]);
const badFrame = () => { throw new Error("protocol"); };

function only(frame, fields) {
  const expected = ["v", "stream", "seq", "kind", ...fields];
  if (Object.keys(frame).length !== expected.length || !expected.every((key) => Object.hasOwn(frame, key))) badFrame();
}

function decodeFrame(bytes, stream, sequence) {
  if (!(bytes instanceof ArrayBuffer) || bytes.byteLength > FRAME_BYTES) badFrame();
  const frame = JSON.parse(decoder.decode(bytes));
  if (!frame || frame.v !== 1 || frame.seq !== sequence || !uuid.test(frame.stream)) badFrame();
  if (stream && frame.stream !== stream) badFrame();
  return frame;
}

function decodePcm(text) {
  if (typeof text !== "string" || text.length > BLOCK_SAMPLES * 8 / 3) badFrame();
  const binary = atob(text);
  if (!binary.length || binary.length > BLOCK_SAMPLES * 2 || binary.length % 2 || btoa(binary) !== text) badFrame();
  return Uint8Array.from(binary, (value) => value.charCodeAt(0));
}

function nextOutput(frame, cursor) {
  only(frame, ["turn", "block", "start", "delta"]);
  if (frame.block !== cursor.block || !Number.isSafeInteger(frame.turn) || frame.turn < cursor.turn) badFrame();
  if (frame.start !== (frame.turn === cursor.turn ? cursor.end : 0)) badFrame();
  const pcm = decodePcm(frame.delta);
  cursor.block += 1;
  cursor.turn = frame.turn;
  cursor.end = frame.start + pcm.length / 2;
  return pcm;
}

function wireState({ onAudio, onCut, finish, watchPlayback }) {
  let inputNext = 0;
  let rendered = { turn: 0, end: 0 };
  let retiredTurn = 0;
  const pending = [];
  const output = { block: 0, turn: 0, end: 0 };
  const receive = {
    "response.output_audio.delta"(frame) {
      const pcm = nextOutput(frame, output);
      if (frame.turn <= retiredTurn) badFrame();
      if (pending.length >= WORKLET_BLOCKS) return;
      pending.push({ block: frame.block, turn: frame.turn, start: frame.start, end: output.end });
      if (pending.length === 1) watchPlayback(true);
      if (onAudio(pcm, frame.block) !== true) finish("slow_peer");
    },
    "output_audio_buffer.cleared"(frame, send) {
      only(frame, ["turn"]);
      if (!Number.isSafeInteger(frame.turn) || frame.turn < output.turn || frame.turn <= retiredTurn) badFrame();
      retiredTurn = frame.turn;
      // A worklet notification that hasn't arrived cannot count as rendered.
      const samples = rendered.turn === frame.turn ? rendered.end : 0;
      onCut();
      send({ kind: "playback.cut_ack", turn: frame.turn, samples });
    },
    heartbeat(frame) { only(frame, []); },
    error(frame) {
      only(frame, ["code"]);
      finish(failures.has(frame.code) ? frame.code : "protocol");
    },
  };
  return {
    receive(frame, send) {
      if (!Object.hasOwn(receive, frame.kind)) badFrame();
      receive[frame.kind](frame, send);
    },
    sendAudio(pcm, send) {
      if (!(pcm instanceof Uint8Array) || pcm.length !== BLOCK_SAMPLES * 2) return finish("protocol");
      const audio = btoa(String.fromCharCode(...pcm));
      const sent = send({ kind: "input_audio_buffer.append", start: inputNext, audio }, true);
      if (sent === DROPPED_MEDIA) return true;
      if (!sent) return false;
      inputNext += BLOCK_SAMPLES;
      return true;
    },
    consumed(block, played) {
      const current = pending.shift();
      if (!current || block !== current.block || typeof played !== "boolean") return finish("protocol");
      watchPlayback(pending.length > 0);
      const prefix = current.turn === rendered.turn ? rendered.end : 0;
      if (played && prefix === current.start) rendered = current;
      return true;
    },
  };
}

export async function openVoiceWebSocket({
  url, issueTicket, createWebSocket, signal, isCurrent, onAudio, onCut = () => {}, onEnd = () => {},
}) {
  const ticket = await issueTicket(signal);
  if (signal?.aborted || !isCurrent()) throw new Error("scope_ended");
  if (typeof ticket !== "string" || !ticketShape.test(ticket)) badFrame();
  return attachVoiceSocket(
    createWebSocket(url, [VOICE_PROTOCOL, `ticket.${ticket}`]),
    { signal, isCurrent, onAudio, onCut, onEnd },
  );
}

function attachVoiceSocket(socket, { signal, isCurrent, onAudio, onCut, onEnd }) {
  const ready = Promise.withResolvers();
  let closed = false;
  let stream;
  let incoming = 0;
  let outgoing = 0;
  let heartbeat;
  let watchdog;
  let playbackWatchdog;
  let sendWatchdog;
  socket.binaryType = "arraybuffer";

  function finish(code, notify = true) {
    if (closed) return false;
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(watchdog);
    clearTimeout(playbackWatchdog);
    clearTimeout(sendWatchdog);
    signal?.removeEventListener("abort", abort);
    socket.removeEventListener("open", opened);
    socket.removeEventListener("message", message);
    socket.removeEventListener("close", lost);
    socket.removeEventListener("error", lost);
    socket.close();
    ready.reject(new Error(code));
    if (stream && notify) onEnd(code);
    return false;
  }

  const watchPlayback = (pending) => {
    clearTimeout(playbackWatchdog);
    if (pending) playbackWatchdog = setTimeout(() => finish("slow_peer"), MEDIA_STALL_MS);
  };
  const state = wireState({ onAudio, onCut, finish, watchPlayback });
  const live = () => !closed && !signal?.aborted && isCurrent();
  const abort = () => finish("scope_ended");
  const lost = () => finish("connection_lost");
  const watch = () => {
    clearTimeout(watchdog);
    watchdog = setTimeout(lost, LEASE_MS);
  };
  const dropWhileBlocked = (needed) => {
    sendWatchdog ??= setTimeout(() => {
      sendWatchdog = undefined;
      if (socket.bufferedAmount + needed > SEND_BYTES) finish("slow_peer");
    }, MEDIA_STALL_MS);
    return DROPPED_MEDIA;
  };
  const send = (body, media = false) => {
    if (!live() || socket.readyState !== 1) return abort();
    const bytes = encoder.encode(JSON.stringify({ v: 1, stream, seq: outgoing, ...body }));
    const buffered = socket.bufferedAmount + bytes.byteLength;
    if (media && buffered > SEND_BYTES) return dropWhileBlocked(bytes.byteLength);
    if (buffered > SEND_BYTES + CONTROL_BYTES) return finish("slow_peer");
    if (media) {
      clearTimeout(sendWatchdog);
      sendWatchdog = undefined;
    }
    try { socket.send(bytes); } catch { return lost(); }
    outgoing += 1;
    return true;
  };
  const handle = {
    sendAudio: (pcm) => !closed && state.sendAudio(pcm, send),
    consumed: (block, played) => !closed && state.consumed(block, played),
    close: () => finish("stopped", false),
  };

  function opened() {
    if (socket.protocol !== VOICE_PROTOCOL || socket.extensions) finish("protocol");
  }

  function accept(frame) {
    if (frame.kind === "error") return state.receive(frame, send);
    if (frame.kind !== "session.created") badFrame();
    only(frame, []);
    stream = frame.stream;
    heartbeat = setInterval(() => send({ kind: "heartbeat" }), 2000);
    ready.resolve(handle);
  }

  function message(event) {
    if (!live()) return abort();
    try {
      const frame = decodeFrame(event.data, stream, incoming);
      incoming += 1;
      watch();
      if (stream) state.receive(frame, send);
      else accept(frame);
    } catch {
      finish("protocol");
    }
  }

  signal?.addEventListener("abort", abort, { once: true });
  socket.addEventListener("open", opened);
  socket.addEventListener("message", message);
  socket.addEventListener("close", lost);
  socket.addEventListener("error", lost);
  watch();
  if (!live()) abort();
  return ready.promise;
}
