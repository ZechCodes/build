import { acquireMicrophone } from "../microphoneLease.js";
import { createPlaybackClock } from "./audioClock.js";
import { createChime } from "./chime.js";
import { createPageTimer } from "./pageTimer.js";
import { createSpeechStart } from "./speechStart.js";

const WORKLET_URL = new URL("./worklet.js?no-inline", import.meta.url).href;
const BLOCK_BYTES = 1920;
const PLAYBACK_BLOCKS = 11;
// As late as a bridge takes sound (`LATE_BY_MS`).
export const CAPTURE_MAX_AGE = 0.4;
// A microphone delivers sound late, so what arrives first after an unmute can be
// from the mute. This covers one that is 300 ms late, with room for a busy
// computer. No browser says how late a Bluetooth headset is, so it is for all.
const OPENING_SECONDS = 0.4;
// Beyond the delay that a browser does report. A report never shortens the wait.
const REPORTED_ROOM_SECONDS = 0.1;
// One slow moment can make a browser report many seconds, and it keeps the longest.
const LONGEST_OPENING_SECONDS = 2;
// An open microphone also sends silence. The bridge waits for eight seconds
// (`LONGEST_STALL`), then blames the connection, so this ends first, also when it runs late.
const MIC_SILENT_MS = 7500;
// Chromium never frees a context that closes while its worklets still run.
const WORKLET_END_MS = 100;
const VOICE_BLOCKS = 2;
const ECHO_DECAY = 0.8;
const MIC_CONSTRAINTS = {
  audio: {
    channelCount: { ideal: 1 },
    echoCancellation: { ideal: true },
    noiseSuppression: { ideal: true },
    autoGainControl: { ideal: true },
  },
  video: false,
};
const MIC_ERRORS = new Map([
  ["NotAllowedError", "mic_denied"],
  ["SecurityError", "mic_denied"],
  ["NotFoundError", "mic_missing"],
  ["NotReadableError", "mic_busy"],
]);

class VoiceAudioError extends Error {}

function stopTracks(stream) {
  stream?.getTracks().forEach((track) => track.stop());
}

function releaseNode(node) {
  if (!node) return;
  node.port.onmessage = null;
  node.port.postMessage({ kind: "end" });
  node.port.close();
  node.disconnect();
}

function closeContext(context) {
  if (context.state !== "closed") void context.close().catch(() => {});
}

function usableContext(context) {
  return context.sampleRate >= 8000 && context.sampleRate <= 192000 && context.audioWorklet;
}

function validPcm(pcm) {
  return pcm instanceof Uint8Array && pcm.length > 0 && pcm.length <= BLOCK_BYTES && pcm.length % 2 === 0;
}

function reportedDelay(track) {
  const milliseconds = track.stats?.maximumLatency;
  return milliseconds > 0 ? milliseconds / 1000 + REPORTED_ROOM_SECONDS : 0;
}

const louderThanEcho = (level, echoLevel) => level > 0.045 + 0.6 * echoLevel;

/** Tells a voice in the room from this device's own playback and its fading echo. */
function createVoiceCheck(onHeard, minimumBlocks) {
  let echoLevel = 0;
  let blocks = 0;
  return {
    reset() { blocks = 0; },
    listen(level, playbackLevel) {
      echoLevel = Math.max(playbackLevel, echoLevel * ECHO_DECAY);
      blocks = louderThanEcho(level, echoLevel) ? blocks + 1 : 0;
      if (blocks >= minimumBlocks) onHeard?.();
    },
  };
}

function requireForeground(documentRef, windowRef) {
  const foreground = !documentRef?.hidden;
  const mainFrame = !windowRef?.top || windowRef.top === windowRef;
  if (!foreground || !mainFrame || windowRef?.isSecureContext === false) {
    throw new VoiceAudioError("audio_unavailable");
  }
}

// Call inside a Start gesture, then open capture only once the voice stream is
// ready. Stop is synchronous and fences pending microphone grants and port events.
export function startVoiceAudio(options = {}) {
  const { signal, onCapture, onConsumed, onFailure, Context, WorkletNode, mediaDevices, documentRef, windowRef } = {
    Context: globalThis.AudioContext,
    WorkletNode: globalThis.AudioWorkletNode,
    mediaDevices: globalThis.navigator?.mediaDevices,
    documentRef: globalThis.document,
    windowRef: globalThis.window,
    ...options,
  };
  const { onMicLevel, onPlaybackLevel, onBargeIn, onHeard, onOpening, onHeld, stopWhenHidden = () => false, targetedCuts = false } = options;
  let stopped = false;
  let initialized = false;
  let capturing = false;
  let captureGeneration = 0;
  let playbackGeneration = 0;
  let playbackLevel = 0;
  let voiceFrames = 0;
  const voiceCheck = createVoiceCheck(onHeard, targetedCuts ? 1 : VOICE_BLOCKS);
  let interruptedTurn = null;
  let playbackTurn = null;
  let clock, sounds;
  let riseWhenSent = false;
  let openingWait = 0;
  // Whether the system, as for a phone call, has kept an opened microphone from its first sound.
  let held = false;
  let started = false;
  let speechStart;
  let lease, context, stream, source, capture, playback;
  let tracks = [];
  const micTimer = createPageTimer(MIC_SILENT_MS, () => fail("mic_silent"));
  const queued = new Map();
  const cancelled = Promise.withResolvers();

  const abort = () => stop();
  const lostMic = () => fail("mic_lost");
  const interrupted = () => fail("audio_interrupted");
  const contextChanged = () => { if (initialized && context.state !== "running") interrupted(); };
  const systemHolds = () => tracks.some((track) => track.muted);
  const taken = () => { if (capturing && !started) hold(); };
  const returned = () => { if (held && !systemHolds()) reopen(); };
  const hidden = () => { if (documentRef?.hidden && stopWhenHidden()) interrupted(); };
  const lifecycle = [
    [signal, "abort", abort],
    [windowRef, "pagehide", interrupted],
    [documentRef, "visibilitychange", hidden],
    [documentRef, "freeze", hidden],
  ];
  const followLifecycle = (method) => lifecycle.forEach(([target, event, listener]) => target?.[method]?.(event, listener));
  const followTracks = (method) => tracks.forEach((track) => {
    track[method]("ended", lostMic);
    track[method]("mute", taken);
    track[method]("unmute", returned);
  });

  function stop(code = "audio_stopped") {
    if (stopped) return;
    stopped = true;
    capturing = false;
    micTimer.stop();
    clearMeters();
    cancelled.reject(new VoiceAudioError(code));
    followLifecycle("removeEventListener");
    context?.removeEventListener("statechange", contextChanged);
    followTracks("removeEventListener");
    stopTracks(stream);
    lease?.release();
    source?.disconnect();
    releaseNode(capture);
    releaseNode(playback);
    queued.clear();
    if (capture) setTimeout(closeWhenQuiet, WORKLET_END_MS);
    else if (context) closeContext(context);
  }

  // Voice can end with the sound that says the microphone went off.
  function closeWhenQuiet() {
    if (sounds.remaining()) setTimeout(closeWhenQuiet, sounds.remaining());
    else closeContext(context);
  }

  function clearMeters() {
    onMicLevel?.(0);
    onPlaybackLevel?.(0);
  }

  function fail(code) {
    if (stopped) return;
    stop(code);
    if (initialized) onFailure?.(code);
  }

  // Browsers queue microphone audio in the source node. Silencing the tracks
  // leaves only silence queued when the microphone reopens.
  function listen(enabled) {
    tracks.forEach((track) => { track.enabled = enabled; });
  }

  /** How many seconds of sound an opening microphone discards. */
  const openingDelay = () => Math.min(LONGEST_OPENING_SECONDS, Math.max(OPENING_SECONDS, ...tracks.map(reportedDelay)));

  function passGate(wait) {
    voiceFrames = 0;
    voiceCheck.reset();
    captureGeneration += 1;
    capture.port.postMessage({ kind: "gate", enabled: capturing, generation: captureGeneration, wait });
    onOpening?.(capturing);
  }

  function openGate() {
    micTimer.restart();
    started = false;
    openingWait = openingDelay();
    speechStart = createSpeechStart();
    passGate(openingWait);
  }

  function hold() {
    if (held) return;
    held = true;
    onHeld?.(true);
  }

  /** What a returning microphone gives first can be from before it was opened. */
  function reopen() {
    held = false;
    onHeld?.(false);
    openGate();
  }

  function closeGate() {
    micTimer.stop();
    held = false;
    passGate(0);
    onMicLevel?.(0);
  }

  function setCapture(enabled) {
    if (stopped || !initialized || enabled === capturing) return;
    capturing = enabled;
    riseWhenSent = false;
    if (enabled) openGate();
    else closeGate();
    listen(enabled);
    if (enabled && systemHolds()) hold();
  }

  /** Falls at once, also as voice ends. Rises once the microphone's sound is being sent. */
  function chime(enabled) {
    riseWhenSent = enabled && capturing;
    if (!enabled) sounds?.play(false);
  }

  function listenForInterruption(level, echoLevel) {
    if (playbackLevel <= 0 || interruptedTurn === playbackTurn) {
      voiceFrames = 0;
      return;
    }
    voiceFrames = louderThanEcho(level, echoLevel) ? voiceFrames + 1 : 0;
    if (voiceFrames < VOICE_BLOCKS) return;
    interruptedTurn = playbackTurn;
    if (targetedCuts) onBargeIn?.(playbackTurn);
    else onBargeIn?.();
  }

  function captureBlock(data) {
    const current = () => capturing && data.generation === captureGeneration;
    if (!current()) return;
    micTimer.restart();
    if (held) return;
    started = true;
    const age = context.currentTime - data.capturedAt;
    // The page was busy. Voice goes on with what the microphone hears now.
    if (age > CAPTURE_MAX_AGE) {
      voiceFrames = 0;
      voiceCheck.reset();
      return;
    }
    onMicLevel?.(data.level);
    const echoLevel = Math.max(playbackLevel, sounds.level());
    voiceCheck.listen(data.level, echoLevel);
    listenForInterruption(data.level, echoLevel);
    // The serialized sender may still own its copy when the worklet reuses
    // the original transfer buffer for a subsequent capture block.
    const pcm = new Uint8Array(data.buffer.slice(0));
    const missed = speechStart.alreadySpeaking(pcm, data.level, echoLevel) ? openingWait : 0;
    const recorded = { at: performance.now() - age * 1000, end: data.capturedAt, missed };
    if (current()) send(pcm, current, recorded);
  }

  function send(pcm, current, recorded) {
    const handedOver = onCapture?.(pcm, current, recorded);
    if (handedOver === false) return fail("audio_stalled");
    if (handedOver && current() && speechStart.decided() && !systemHolds()) sending();
  }

  // Later than the first sound sent, so that the check for speech can't hear the sound this plays.
  function sending() {
    onOpening?.(false);
    if (!riseWhenSent) return;
    riseWhenSent = false;
    sounds.play(true);
  }

  function onCaptureMessage({ data }) {
    if (stopped) return;
    try {
      captureBlock(data);
      if (!stopped && data.buffer) capture.port.postMessage({ kind: "recycle", buffer: data.buffer }, [data.buffer]);
    } catch {
      fail("audio_stalled");
    }
  }

  function consumed(id, played) {
    if (!queued.delete(id)) return;
    try {
      if (onConsumed?.(id, played, clock.played(id)) === false) fail("audio_stalled");
    } catch {
      fail("audio_stalled");
    }
  }

  function onPlaybackMessage({ data }) {
    if (stopped || data.generation !== playbackGeneration) return;
    if (data.kind === "stalled") return fail("audio_stalled");
    const rendered = renderSpans(data.spans);
    if (!targetedCuts || rendered || !data.level) setPlaybackLevel(data.level);
  }

  function renderSpans(spans) {
    let rendered = false;
    for (const span of spans) {
      if (targetedCuts) {
        const turn = queued.get(span.id);
        if (turn === undefined) continue;
        playbackTurn = turn;
        rendered = true;
      }
      clock.render(span);
      if (span.complete) consumed(span.id, true);
    }
    return rendered;
  }

  function setPlaybackLevel(level) {
    if (playbackLevel === level) return;
    playbackLevel = level;
    onPlaybackLevel?.(playbackLevel);
  }

  function cut(turn) {
    if (stopped || !initialized) return;
    if (targetedCuts && turn !== undefined) return cutTurn(turn);
    clock.freeze();
    playbackGeneration += 1;
    playback.port.postMessage({ kind: "cut", generation: playbackGeneration });
    playbackTurn = null;
    playbackLevel = 0;
    onPlaybackLevel?.(0);
    for (const id of queued.keys()) consumed(id, false);
  }

  function cutTurn(turn) {
    clock.freeze(turn);
    playback.port.postMessage({ kind: "cut_turn", generation: playbackGeneration, turn });
    if (turn === playbackTurn) {
      // Hold still needs the last rendered turn, even after local playback ends.
      setPlaybackLevel(0);
    }
    for (const [id, queuedTurn] of queued) {
      if (queuedTurn === turn) consumed(id, false);
    }
  }

  async function requestMicrophone() {
    let granted;
    try {
      granted = await mediaDevices.getUserMedia(MIC_CONSTRAINTS);
    } catch (error) {
      throw new VoiceAudioError(MIC_ERRORS.get(error?.name) ?? "mic_unavailable");
    }
    if (stopped) {
      stopTracks(granted);
      return;
    }
    stream = granted;
    tracks = stream.getAudioTracks();
    if (!tracks.length || tracks.some((track) => track.readyState !== "live")) {
      throw new VoiceAudioError("mic_lost");
    }
    followTracks("addEventListener");
  }

  function connectGraph() {
    capture = new WorkletNode(context, "build-voice-capture", { outputChannelCount: [1] });
    playback = new WorkletNode(context, "build-voice-playback", { numberOfInputs: 0, outputChannelCount: [1] });
    capture.port.onmessage = onCaptureMessage;
    playback.port.onmessage = onPlaybackMessage;
    capture.addEventListener("processorerror", interrupted, { once: true });
    playback.addEventListener("processorerror", interrupted, { once: true });
    listen(false);
    source = context.createMediaStreamSource(stream);
    source.connect(capture);
    capture.connect(context.destination);
    playback.connect(context.destination);
  }

  function prepare() {
    if (signal?.aborted) throw new VoiceAudioError("audio_stopped");
    requireForeground(documentRef, windowRef);
    if (!Context || !WorkletNode || !mediaDevices?.getUserMedia) throw new VoiceAudioError("audio_unavailable");
    const attempt = acquireMicrophone("voice session");
    if (attempt.busy) throw new VoiceAudioError("mic_busy");
    lease = attempt;
    context = new Context({ latencyHint: "interactive" });
    if (!usableContext(context)) {
      throw new VoiceAudioError("audio_unavailable");
    }
    clock = createPlaybackClock(context);
    sounds = createChime(context);
    context.addEventListener("statechange", contextChanged);
  }

  async function open() {
    prepare();
    await Promise.all([context.resume(), context.audioWorklet.addModule(WORKLET_URL), requestMicrophone()]);
    if (stopped) return;
    if (documentRef?.hidden && stopWhenHidden()) throw new VoiceAudioError("audio_interrupted");
    if (context.state !== "running") throw new VoiceAudioError("audio_interrupted");
    connectGraph();
    initialized = true;
  }

  followLifecycle("addEventListener");
  const ready = Promise.race([open(), cancelled.promise]).catch((error) => {
    stop();
    throw error instanceof VoiceAudioError ? error : new VoiceAudioError("audio_unavailable");
  });

  return {
    ready,
    openingDelay,
    setCapture,
    chime,
    startCapture: () => setCapture(true),
    play(pcm, id, metadata) {
      if (stopped || !initialized || queued.size >= PLAYBACK_BLOCKS || queued.has(id)) return false;
      if (!validPcm(pcm)) return false;
      const buffer = pcm.slice().buffer;
      const turn = metadata?.turn ?? playbackGeneration;
      queued.set(id, turn);
      clock.add(id, buffer.byteLength / 2, metadata);
      if (!targetedCuts) playbackTurn = turn;
      playback.port.postMessage({ kind: "play", id, generation: playbackGeneration, buffer, ...(targetedCuts && { turn }) }, [buffer]);
      return true;
    },
    playedSamples: (id) => clock?.played(id) ?? 0,
    heardPrefix: (turn) => clock?.prefix(turn) ?? 0,
    renderedTurn: () => playbackTurn,
    cut,
    stop: abort,
  };
}
