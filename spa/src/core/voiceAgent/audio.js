import { acquireMicrophone } from "../microphoneLease.js";

const WORKLET_URL = new URL("./worklet.js?no-inline", import.meta.url).href;
const PCM_RATE = 24_000;
const BLOCK_BYTES = 1920;
// Eight blocks cover a 300 ms delivery gap, with three blocks of render headroom.
const PLAYBACK_BLOCKS = 11;
const CAPTURE_MAX_AGE = 0.12;
const CAPTURE_STALL_MS = 1000;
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
  node.port.close();
  node.disconnect();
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
  let stopped = false;
  let initialized = false;
  let capturing = false;
  let lease, context, stream, source, capture, playback;
  let tracks = [];
  let lastQueued = null;
  let lastCut = null;
  let captureDeadline, captureTimer;
  const queued = new Set();
  const cancelled = Promise.withResolvers();

  const abort = () => stop();
  const lostMic = () => fail("mic_lost");
  const interrupted = () => fail("audio_interrupted");
  const contextChanged = () => { if (initialized && context.state !== "running") interrupted(); };
  const lifecycle = [
    [signal, "abort", abort],
    [windowRef, "pagehide", interrupted],
  ];

  function stop(code = "audio_stopped") {
    if (stopped) return;
    stopped = true;
    capturing = false;
    clearTimeout(captureTimer);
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
    if (context && context.state !== "closed") void context.close().catch(() => {});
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

  function onCaptureMessage({ data }) {
    if (!capturing) return;
    const age = context.currentTime - data.capturedAt;
    const now = performance.now();
    if (data.kind === "stalled" || age * 1000 >= CAPTURE_STALL_MS || now >= captureDeadline) {
      fail("audio_stalled");
      return;
    }
    try {
      if (age <= CAPTURE_MAX_AGE) {
        captureDeadline = now + CAPTURE_STALL_MS;
        // The sender can retain its copy after the worklet reuses the original.
        if (onCapture?.(new Uint8Array(data.buffer.slice(0))) === false) fail("audio_stalled");
      }
      // Reclaim even expired blocks so capture can continue with fresh input.
      if (!stopped) capture.port.postMessage({ kind: "recycle", buffer: data.buffer }, [data.buffer]);
    } catch {
      fail("audio_stalled");
    }
  }

  function onPlaybackMessage({ data }) {
    if (stopped) return;
    if (data.kind === "stalled") {
      fail("audio_stalled");
      return;
    }
    if (!queued.delete(data.id)) return;
    try {
      if (onConsumed?.(data.id, data.played) === false) fail("audio_stalled");
    } catch {
      fail("audio_stalled");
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
    tracks.forEach((track) => track.addEventListener("ended", lostMic, { once: true }));
  }

  function connectGraph() {
    capture = new WorkletNode(context, "build-voice-capture", {
      channelCount: 1, channelCountMode: "explicit", outputChannelCount: [1],
    });
    playback = new WorkletNode(context, "build-voice-playback", { numberOfInputs: 0, outputChannelCount: [1] });
    capture.port.onmessage = onCaptureMessage;
    playback.port.onmessage = onPlaybackMessage;
    capture.addEventListener("processorerror", interrupted, { once: true });
    playback.addEventListener("processorerror", interrupted, { once: true });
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
    context = new Context({ latencyHint: "interactive", sampleRate: PCM_RATE });
    if (context.sampleRate !== PCM_RATE || !context.audioWorklet) throw new VoiceAudioError("audio_unavailable");
    context.addEventListener("statechange", contextChanged);
  }

  async function open() {
    prepare();
    await Promise.all([context.resume(), context.audioWorklet.addModule(WORKLET_URL), requestMicrophone()]);
    if (stopped) return;
    requireForeground(documentRef, windowRef);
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
    startCapture() {
      if (stopped || !initialized || capturing) return;
      capturing = true;
      captureDeadline = performance.now() + CAPTURE_STALL_MS;
      captureTimer = setTimeout(checkCaptureProgress, CAPTURE_STALL_MS);
      capture.port.postMessage({ kind: "start" });
    },
    play(pcm, id) {
      if (stopped || !initialized || queued.size >= PLAYBACK_BLOCKS || queued.has(id)) return false;
      if (!(pcm instanceof Uint8Array) || !pcm.length || pcm.length > BLOCK_BYTES || pcm.length % 2) return false;
      const buffer = pcm.slice().buffer;
      queued.add(id);
      lastQueued = id;
      playback.port.postMessage({ kind: "play", id, buffer }, [buffer]);
      return true;
    },
    cut() {
      if (stopped || !queued.size || lastCut === lastQueued) return;
      lastCut = lastQueued;
      playback.port.postMessage({ kind: "cut" });
    },
    stop: abort,
  };
}
