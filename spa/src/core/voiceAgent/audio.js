import { acquireMicrophone } from "../microphoneLease.js";
import { createPlaybackClock } from "./audioClock.js";
import { createChime } from "./chime.js";

const WORKLET_URL = new URL("./worklet.js?no-inline", import.meta.url).href;
const BLOCK_BYTES = 1920;
const PLAYBACK_BLOCKS = 11;
const CAPTURE_MAX_AGE = 0.12;
const CAPTURE_STALL_MS = 1500;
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

const louderThanEcho = (level, echoLevel) => level > 0.045 + 0.6 * echoLevel;

/** Tells a voice in the room from this device's own playback and its fading echo. */
function createVoiceCheck(onHeard) {
  let echoLevel = 0;
  let blocks = 0;
  return {
    reset() { blocks = 0; },
    listen(level, playbackLevel) {
      echoLevel = Math.max(playbackLevel, echoLevel * ECHO_DECAY);
      blocks = louderThanEcho(level, echoLevel) ? blocks + 1 : 0;
      if (blocks >= VOICE_BLOCKS) onHeard?.();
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
  const { onMicLevel, onPlaybackLevel, onBargeIn, onHeard, stopWhenHidden = () => false } = options;
  let stopped = false;
  let initialized = false;
  let capturing = false;
  let captureGeneration = 0;
  let playbackGeneration = 0;
  let playbackLevel = 0;
  let voiceFrames = 0;
  const voiceCheck = createVoiceCheck(onHeard);
  let interruptedTurn = null;
  let playbackTurn = null;
  let clock, sounds;
  let riseWhenSent = false;
  let lease, context, stream, source, capture, playback;
  let tracks = [];
  let captureDeadline, captureTimer;
  const queued = new Set();
  const cancelled = Promise.withResolvers();

  const abort = () => stop();
  const lostMic = () => fail("mic_lost");
  const interrupted = () => fail("audio_interrupted");
  const contextChanged = () => { if (initialized && context.state !== "running") interrupted(); };
  const hidden = () => { if (documentRef?.hidden && stopWhenHidden()) interrupted(); };
  const lifecycle = [
    [signal, "abort", abort],
    [windowRef, "pagehide", interrupted],
    [documentRef, "visibilitychange", hidden],
    [documentRef, "freeze", hidden],
  ];

  function stop(code = "audio_stopped") {
    if (stopped) return;
    stopped = true;
    capturing = false;
    clearTimeout(captureTimer);
    clearMeters();
    cancelled.reject(new VoiceAudioError(code));
    for (const [target, event, listener] of lifecycle) target?.removeEventListener(event, listener);
    context?.removeEventListener("statechange", contextChanged);
    tracks.forEach((track) => track.removeEventListener("ended", lostMic));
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

  function checkCaptureProgress() {
    const remaining = captureDeadline - performance.now();
    if (remaining <= 0) fail("audio_stalled");
    else captureTimer = setTimeout(checkCaptureProgress, remaining);
  }

  // Browsers queue microphone audio in the source node. Silencing the tracks
  // leaves only silence queued when the microphone reopens.
  function listen(enabled) {
    tracks.forEach((track) => { track.enabled = enabled; });
  }

  function setCapture(enabled) {
    if (stopped || !initialized || enabled === capturing) return;
    capturing = enabled;
    riseWhenSent = false;
    clearTimeout(captureTimer);
    if (enabled) {
      captureDeadline = performance.now() + CAPTURE_STALL_MS;
      captureTimer = setTimeout(checkCaptureProgress, CAPTURE_STALL_MS);
    }
    voiceFrames = 0;
    voiceCheck.reset();
    captureGeneration += 1;
    capture.port.postMessage({ kind: "gate", enabled, generation: captureGeneration });
    listen(enabled);
    if (!enabled) onMicLevel?.(0);
  }

  /** Falls at once, also as voice ends. Rises when the microphone's sound is next sent. */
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
    onBargeIn?.();
  }

  function captureBlock(data) {
    const current = () => capturing && data.generation === captureGeneration;
    if (!current()) return;
    const age = context.currentTime - data.capturedAt;
    const now = performance.now();
    if (data.kind === "stalled" || age * 1000 >= CAPTURE_STALL_MS || now >= captureDeadline) {
      fail("audio_stalled");
      return;
    }
    if (age > CAPTURE_MAX_AGE) {
      voiceFrames = 0;
      voiceCheck.reset();
      return;
    }
    captureDeadline = now + CAPTURE_STALL_MS;
    onMicLevel?.(data.level);
    const echoLevel = Math.max(playbackLevel, sounds.level());
    voiceCheck.listen(data.level, echoLevel);
    listenForInterruption(data.level, echoLevel);
    // The serialized sender may still own its copy when the worklet reuses
    // the original transfer buffer for a subsequent capture block.
    const recorded = { at: now - age * 1000, end: data.capturedAt };
    if (current()) send(new Uint8Array(data.buffer.slice(0)), current, recorded);
  }

  function send(pcm, current, recorded) {
    if (onCapture?.(pcm, current, recorded) === false) return fail("audio_stalled");
    if (!riseWhenSent || !current()) return;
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
    for (const span of data.spans) {
      clock.render(span);
      if (span.complete) consumed(span.id, true);
    }
    if (playbackLevel === data.level) return;
    playbackLevel = data.level;
    onPlaybackLevel?.(playbackLevel);
  }

  function cut() {
    if (stopped || !initialized) return;
    clock.freeze();
    playbackGeneration += 1;
    playback.port.postMessage({ kind: "cut", generation: playbackGeneration });
    playbackLevel = 0;
    onPlaybackLevel?.(0);
    for (const id of queued) consumed(id, false);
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
    tracks.forEach((track) => track.addEventListener("ended", lostMic, { once: true }));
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

  for (const [target, event, listener] of lifecycle) target?.addEventListener(event, listener);
  const ready = Promise.race([open(), cancelled.promise]).catch((error) => {
    stop();
    throw error instanceof VoiceAudioError ? error : new VoiceAudioError("audio_unavailable");
  });

  return {
    ready,
    setCapture,
    chime,
    startCapture: () => setCapture(true),
    play(pcm, id, metadata) {
      if (stopped || !initialized || queued.size >= PLAYBACK_BLOCKS || queued.has(id)) return false;
      if (!validPcm(pcm)) return false;
      const buffer = pcm.slice().buffer;
      queued.add(id);
      clock.add(id, buffer.byteLength / 2, metadata);
      playbackTurn = metadata?.turn ?? playbackGeneration;
      playback.port.postMessage({ kind: "play", id, generation: playbackGeneration, buffer }, [buffer]);
      return true;
    },
    playedSamples: (id) => clock?.played(id) ?? 0,
    heardPrefix: (turn) => clock?.prefix(turn) ?? 0,
    cut,
    stop: abort,
  };
}
