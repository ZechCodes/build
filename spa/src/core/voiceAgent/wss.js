import { VOICE_PROTOCOL } from "./descriptor.js";
import { createAnnouncement } from "./announcement.js";
import { createPageTimer } from "./pageTimer.js";
import { createPlaybackCuts } from "./playbackCuts.js";
import { createToolFrames, toolFrame } from "./toolFrames.js";

const FRAME_BYTES = 16 * 1024;
const SEND_BYTES = 12 * 1024;
const MEDIA_SEND_BYTES = 10 * 1024;
const BLOCK_SAMPLES = 960;
const SAMPLE_RATE = 24_000;
const BLOCK_SECONDS = BLOCK_SAMPLES / SAMPLE_RATE;
// Match the audio graph’s 440 ms playback queue.
const WORKLET_BLOCKS = 11;
const PLAYBACK_STALL_MS = 1000;
// A bridge that measures how late sound comes waits as long for this end (`LONGEST_STALL`).
const SEND_STALL_MS = { untimed: 1000, timed: 8000 };
// Without a clock the page can't tell the bridge that sound is missing, so the
// model would take two halves for one sentence.
const LONGEST_UNTOLD_GAP_MS = 1500;
const DROPPED_MEDIA = Symbol("dropped voice input");
// Two seconds more, because the last greeting may have come just before a stall.
const LEASE_MS = { untimed: 6000, timed: 10_000 };
// The bridge's close code when another device takes the session over.
const TAKEN_OVER_CLOSE = 4001;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const ticketShape = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;
const failures = new Set(["busy", "provider_unavailable", "model_not_ready", "service_incompatible", "service_gone", "destination_changed", "slow_peer", "slow_connection"]);
const pageTime = () => Math.round(performance.now());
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

function wireState({ onAudio, onCut, onIgnored, onSpeechResumed, onSpeechMissed, finish, controls, targetedCuts, announcements, clock, watchPlayback }) {
  let inputNext = 0;
  // The end of the last sound sent since the microphone opened, by the audio clock.
  let inputEnd = null;
  // The end of the last sound taken, or when the microphone opened, by the page's clock.
  let inputAt = null;
  // Speech that was under way as the microphone opened, until the bridge is told.
  let missedStart = 0;
  let clockId = 0;
  let rendered = { turn: 0, end: 0 };
  let serverRetiredTurn = 0;
  let retiredTurn = 0;
  let lastCut = { turn: 0, samples: 0 };
  let inputOpen = null;
  let held = false;
  let suppressOutput = false;
  let holdGeneration = 0;
  let ignoredId = 0;
  const pending = [];
  const output = { block: 0, turn: 0, end: 0 };
  const announcement = createAnnouncement();
  const turnCuts = targetedCuts ? createPlaybackCuts() : null;
  function cut(turn) {
    const fallback = rendered.turn === turn ? rendered.end : 0;
    retiredTurn = Math.max(retiredTurn, turn);
    const position = controls ? onCut(turn) : onCut();
    const limit = output.turn === turn ? output.end : 0;
    const samples = Number.isSafeInteger(position) && position >= 0 ? Math.min(position, limit) : fallback;
    lastCut = { turn, samples };
    return samples;
  }

  /** How much sound to report as lost before this block. */
  function leftOut({ end, missed = 0 }) {
    missedStart += Math.round(missed * SAMPLE_RATE);
    inputEnd ??= end - BLOCK_SECONDS;
    const samples = Math.round((end - inputEnd) * SAMPLE_RATE) - BLOCK_SAMPLES;
    // Blocks end on the audio graph's own steps, up to 6 ms apart.
    return missedStart + (samples < BLOCK_SAMPLES / 2 ? 0 : samples);
  }

  function countSent(start, recorded) {
    inputNext = start + BLOCK_SAMPLES;
    missedStart = 0;
    if (clock) inputEnd = recorded.end;
  }

  function followsLongUntoldGap(recorded) {
    if (clock || !recorded) return false;
    const since = recorded.at - (inputAt ?? recorded.at);
    inputAt = recorded.at;
    return since >= LONGEST_UNTOLD_GAP_MS;
  }

  function soundFrame(pcm, start, recorded) {
    const audio = btoa(String.fromCharCode(...pcm));
    const time = clock ? { at: Math.round(recorded.at) } : {};
    return { kind: "input_audio_buffer.append", start, audio, ...time };
  }

  function interrupt(send, turn = output.turn) {
    if (!controls || suppressOutput || turn <= retiredTurn || turnCuts?.cutLocally(turn)) return true;
    const samples = turnCuts ? turnCuts.count(turn, () => onCut(turn)) : cut(turn);
    return send({ kind: "playback.interrupt", turn, samples });
  }

  function acceptClear(turn, send) {
    if (!Number.isSafeInteger(turn) || turn < 0) badFrame();
    if (turnCuts) {
      if (turn === 0 || turn > output.turn) badFrame();
      if (!turnCuts.clear(turn)) return;
      const samples = turnCuts.count(turn, () => onCut(turn));
      send({ kind: "playback.cut_ack", turn, samples });
      return;
    }
    if (turn < output.turn || turn <= serverRetiredTurn) badFrame();
    serverRetiredTurn = turn;
    // A local cut may have raced with the provider's request for the same turn.
    const samples = turn === lastCut.turn ? lastCut.samples : cut(turn);
    send({ kind: "playback.cut_ack", turn, samples });
  }

  function shouldPlay(turn, send) {
    if (turn <= serverRetiredTurn || turnCuts?.cleared(turn)) badFrame();
    turnCuts?.delivered(turn, output.end);
    if (suppressOutput) retiredTurn = Math.max(retiredTurn, turn);
    if (announcement.mustStop(turn)) interrupt(send);
    return turn > retiredTurn && !turnCuts?.cutLocally(turn);
  }

  const receive = {
    "response.output_audio.delta"(frame, send) {
      const pcm = nextOutput(frame, output);
      const { block, turn, start } = frame;
      if (!shouldPlay(turn, send)) return;
      // Sequence the full reply even if the local playback queue is full.
      if (pending.length >= WORKLET_BLOCKS) return;
      pending.push({ block, turn, start, end: output.end });
      if (pending.length === 1) watchPlayback(true);
      const accepted = controls ? onAudio(pcm, block, { turn, start }) : onAudio(pcm, block);
      if (accepted !== true) finish("slow_peer");
    },
    "output_audio_buffer.cleared"(frame, send) {
      only(frame, ["turn"]);
      acceptClear(frame.turn, send);
    },
    "build.resumed"(frame) {
      only(frame, ["generation", "turn"]);
      const { generation, turn } = frame;
      if (!controls || !Number.isSafeInteger(generation) || generation <= 0 || generation > holdGeneration) badFrame();
      if (!Number.isSafeInteger(turn) || turn < 0) badFrame();
      if (held || generation !== holdGeneration) return;
      retiredTurn = Math.max(retiredTurn, turn);
      turnCuts?.resumed(retiredTurn);
      suppressOutput = false;
    },
    "build.speech_ignored"(frame) {
      only(frame, ["id", "spoken"]);
      const { id, spoken } = frame;
      if (!Number.isSafeInteger(id) || id <= ignoredId || typeof spoken !== "boolean") badFrame();
      ignoredId = id;
      onIgnored({ id, spoken });
    },
    "build.speech_resumed"(frame) { only(frame, []); onSpeechResumed(); },
    "build.speech_missed"(frame) { only(frame, []); onSpeechMissed?.(); },
    heartbeat(frame) { only(frame, []); },
    "build.clock"(frame, send) {
      only(frame, ["id"]);
      if (!clock || !Number.isSafeInteger(frame.id) || frame.id <= clockId) badFrame();
      clockId = frame.id;
      send({ kind: "build.clock", id: clockId, at: pageTime() });
    },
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
    /** True once the socket has the sound, null when it was left out, and false when voice can't go on. */
    sendAudio(pcm, send, current, recorded) {
      if (controls && inputOpen !== true || !current()) return null;
      if (!(pcm instanceof Uint8Array) || pcm.length !== BLOCK_SAMPLES * 2) return finish("protocol");
      if (followsLongUntoldGap(recorded)) return false;
      const start = inputNext + (clock ? leftOut(recorded) : 0);
      const handedOff = send(soundFrame(pcm, start, recorded), current);
      if (handedOff === true) countSent(start, recorded);
      return handedOff === DROPPED_MEDIA ? null : handedOff;
    },
    /** An open microphone's sound starts after `wait` seconds. Only the page knows
     * whether anyone spoke in them, and says so with the sound. */
    setInputGate(open, wait, send) {
      if (!controls || inputOpen === open) return true;
      inputOpen = open;
      inputEnd = null;
      missedStart = 0;
      const at = pageTime() + Math.round(wait * 1000);
      inputAt = open ? at : null;
      return send({ kind: "build.input_gate", open, ...(clock && { at }) });
    },
    setHold(next, send, audibleTurn) {
      if (!controls || held === next) return true;
      held = next;
      suppressOutput = true;
      holdGeneration += 1;
      const turn = held ? holdTurn(audibleTurn) : 0;
      const samples = held ? holdCut(turn) : 0;
      return send({ kind: "build.hold", held, turn, samples, generation: holdGeneration });
    },
    interrupt,
    answer: (id, send) => id === ignoredId && send({ kind: "build.answer", id }),
    announce(text, send) {
      if (!announcements() || held || suppressOutput) return false;
      announcement.requested(output.turn);
      return send({ kind: "conversation.item.create", item: {
        type: "message", role: "user", content: [{ type: "input_text", text }],
      } });
    },
    setTalking(talking, send) {
      announcement.setTalking(talking);
      if (announcement.mustStop(output.turn)) interrupt(send);
    },
    consumed(block, played, samples) {
      const index = consumedIndex(block, played);
      if (index < 0 || typeof played !== "boolean") return finish("protocol");
      const [current] = pending.splice(index, 1);
      watchPlayback(pending.length > 0);
      const prefix = current.turn === rendered.turn ? rendered.end : 0;
      if (prefix !== current.start) return true;
      const heard = Number.isSafeInteger(samples) ? samples : (played ? current.end - current.start : 0);
      rendered = { turn: current.turn, end: Math.min(current.end, current.start + Math.max(0, heard)) };
      return true;
    },
  };

  function consumedIndex(block, played) {
    if (pending[0]?.block === block) return 0;
    return turnCuts && played === false ? pending.findIndex((entry) => entry.block === block) : -1;
  }

  function holdTurn(audibleTurn) {
    return turnCuts ? audibleTurn ?? 0 : output.turn;
  }

  function holdCut(turn) {
    if (!turnCuts) return cut(turn);
    retiredTurn = Math.max(retiredTurn, output.turn);
    const played = onCut(turn, true);
    return turnCuts.count(turn, () => played);
  }
}

export async function openVoiceWebSocket({
  url, issueTicket, createWebSocket, signal, isCurrent, ...session
}) {
  const ticket = await issueTicket(signal);
  if (signal?.aborted || !isCurrent()) throw new Error("scope_ended");
  if (typeof ticket !== "string" || !ticketShape.test(ticket)) badFrame();
  return attachVoiceSocket(
    createWebSocket(url, [VOICE_PROTOCOL, `ticket.${ticket}`]),
    { signal, isCurrent, ...session },
  );
}

/** Speak the voice protocol over `socket`: a WebSocket, or anything that behaves
 * as one. Resolves once the bridge has created the session. */
export function attachVoiceSocket(socket, { signal, isCurrent, onAudio, onCut = () => {}, onEnd = () => {}, controls = false, targetedCuts, buildOptions, announcements = false, notices = false, clock, tools, startingMap, readStartingMap, onVoiceTurn, onInputLoss, onToolCall, onToolRetired, onResultsTooLong, onIgnored = () => {}, onSpeechResumed = () => {}, onSpeechMissed }) {
  const ready = Promise.withResolvers();
  let closed = false;
  let stream;
  let incoming = 0;
  let outgoing = 0;
  let heartbeat;
  let watchdog;
  let sendWatchdog;
  socket.binaryType = "arraybuffer";

  function finish(code, notify = true) {
    if (closed) return false;
    closed = true;
    toolState.close();
    clearInterval(heartbeat);
    clearTimeout(watchdog);
    playbackTimer.stop();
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

  const playbackTimer = createPageTimer(PLAYBACK_STALL_MS, () => finish("slow_peer"));
  const watchPlayback = (pending) => {
    if (pending) playbackTimer.restart();
    else playbackTimer.stop();
  };
  let features;
  let lastTurn = 0;
  const canAnnounce = () => buildOptions ? features?.has("announcements") : announcements;
  const state = wireState({ onAudio, onCut, onIgnored, onSpeechResumed, onSpeechMissed, finish, controls, targetedCuts, announcements: canAnnounce, clock, watchPlayback });
  const live = () => !closed && !signal?.aborted && isCurrent();
  const toolState = createToolFrames({ tools, onToolCall, onToolRetired, onResultsTooLong, live, settleStopped: buildOptions });
  const abort = () => finish("scope_ended");
  const lost = (event) => finish(event?.code === TAKEN_OVER_CLOSE ? "taken_over" : event?.detail || "connection_lost");
  const watch = () => {
    clearTimeout(watchdog);
    watchdog = setTimeout(lost, clock ? LEASE_MS.timed : LEASE_MS.untimed);
  };
  const dropWhileBlocked = (needed) => {
    sendWatchdog ??= setTimeout(() => {
      sendWatchdog = undefined;
      if (socket.bufferedAmount + needed > MEDIA_SEND_BYTES) finish("slow_peer");
    }, clock ? SEND_STALL_MS.timed : SEND_STALL_MS.untimed);
    return DROPPED_MEDIA;
  };
  const send = (body, mediaCurrent) => {
    if (!live()) return abort();
    // A closing socket reports its reason next. The lease still bounds the wait.
    if (socket.readyState === 2) return DROPPED_MEDIA;
    if (socket.readyState !== 1) return abort();
    const bytes = encoder.encode(JSON.stringify({ v: 1, stream, seq: outgoing, ...body }));
    const buffered = socket.bufferedAmount + bytes.byteLength;
    if (mediaCurrent) {
      if (!mediaCurrent()) return DROPPED_MEDIA;
      if (buffered > MEDIA_SEND_BYTES) return dropWhileBlocked(bytes.byteLength);
      clearTimeout(sendWatchdog);
      sendWatchdog = undefined;
    } else if (buffered > SEND_BYTES) return finish("slow_peer");
    try { socket.send(bytes); } catch { return lost(); }
    outgoing += 1;
    return true;
  };
  const handle = {
    sendAudio: (pcm, current = () => true, recorded) => !closed && state.sendAudio(pcm, send, current, recorded),
    consumed: (block, played, samples) => !closed && state.consumed(block, played, samples),
    setInputGate: (open, wait = 0) => !closed && state.setInputGate(open, wait, send),
    setHold: (held, turn) => !closed && state.setHold(held, send, turn),
    interrupt: (turn) => !closed && state.interrupt(send, turn),
    announce: (text) => !closed && state.announce(text, send),
    answer: (id) => !closed && state.answer(id, send),
    // A bridge without notices ends voice on this frame.
    endTurn: (callId) => !closed && notices && send({ kind: "build.end_turn", call_id: callId }),
    setTalking: (talking) => { if (!closed) state.setTalking(talking, send); },
    close: () => finish("stopped", false),
  };

  function opened() {
    if (socket.protocol !== VOICE_PROTOCOL || socket.extensions) finish("protocol");
  }

  function receiveBuildEvent(frame) {
    if (!features?.has("tools")) badFrame();
    if (frame.kind === "build.input_loss") {
      only(frame, ["at"]);
      if (!isPageTime(frame.at)) badFrame();
      onInputLoss?.(frame.at);
      return;
    }
    const turn = readBuildTurn(frame, lastTurn);
    lastTurn = frame.turn;
    onVoiceTurn?.(turn);
  }

  function accept(frame) {
    if (frame.kind === "error") return state.receive(frame, send);
    if (frame.kind !== "session.created") badFrame();
    features = selectedFeatures(frame, { buildOptions, tools, announcements });
    stream = frame.stream;
    // Tells the bridge that this page times its sound, before anything else is sent.
    if (clock) send({ kind: "build.clock", id: 0, at: pageTime() });
    completeSetup().catch(() => finish("scope_ended"));
  }

  async function completeSetup() {
    if (notices) send({ kind: "build.notices" });
    const map = buildOptions
      ? features.has("context") && await readStartingMap?.()
      : startingMap;
    if (!live()) return;
    if (map) send({ kind: "build.context", ...map });
    if (!controls) heartbeat = setInterval(() => send({ kind: "heartbeat" }), 2000);
    ready.resolve(handle);
  }

  function message(event) {
    if (!live()) return abort();
    try {
      const frame = decodeFrame(event.data, stream, incoming);
      incoming += 1;
      watch();
      if (!stream) accept(frame);
      else receive(frame);
    } catch {
      finish("protocol");
    }
  }

  function receive(frame) {
    if (frame.kind === "build.turn" || frame.kind === "build.input_loss") return receiveBuildEvent(frame);
    if (!toolFrame(frame)) return state.receive(frame, send);
    if (buildOptions && (!features.has("tools") || (frame.kind === "response.function_call_arguments.done"
      && (!lastTurn || frame.response_id !== `v1-${lastTurn}`)))) badFrame();
    toolState.receive(frame, only, send);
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

const isPageTime = (value) => value === null || Number.isSafeInteger(value) && value >= 0;

function readBuildTurn(frame, previous) {
  only(frame, ["turn", "input_at", "input_closed", "continues"]);
  if (!Number.isSafeInteger(frame.turn) || frame.turn <= previous
    || !isPageTime(frame.input_at) || typeof frame.input_closed !== "boolean" || typeof frame.continues !== "boolean") badFrame();
  return { turn: frame.turn, inputAt: frame.input_at, inputClosed: frame.input_closed, continues: frame.continues };
}

function requestedFeatures(tools, announcements) {
  const allowed = new Set();
  if (tools?.length) allowed.add("tools");
  if (tools?.some(({ name }) => name === "get_context")) allowed.add("context");
  if (announcements) allowed.add("announcements");
  return allowed;
}

function selectedFeatures(frame, { buildOptions, tools, announcements }) {
  only(frame, buildOptions ? ["features"] : []);
  if (!buildOptions) return null;
  const list = frame.features;
  if (!Array.isArray(list)) badFrame();
  const selected = new Set(list);
  const allowed = requestedFeatures(tools, announcements);
  if (selected.size !== list.length || list.some((feature) => !allowed.has(feature))) badFrame();
  if (selected.has("context") && !selected.has("tools")) badFrame();
  return selected;
}
