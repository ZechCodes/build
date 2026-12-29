// One voice recording: asking for the microphone, recording, and holding the
// result until it is sent or discarded. It draws nothing and sends nothing.
//
// The microphone is only ever requested by `start()`, and it is released the
// moment a recording ends, for any reason. Each start takes a new attempt
// number, so a permission prompt answered late, or a stop event from a
// discarded recording, cannot bring the old attempt back.

import { acquireMicrophone } from "./microphoneLease.js";

// Short voice messages must fit a listening model’s audio input.
const RECORDING_MAX_BYTES = 5 * 1024 * 1024;
const FORMATS = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
const EXTENSIONS = { "audio/webm": "webm", "audio/mp4": "m4a", "audio/ogg": "ogg" };
const CHUNK_MS = 250;
const IDLE = Object.freeze({ phase: "idle", recording: null, error: "", interrupted: false, startedAt: null, maxMs: null });

const START_ERRORS = {
  NotAllowedError: "Build does not have microphone access. Allow it in your browser or system settings.",
  SecurityError: "Build does not have microphone access. Allow it in your browser or system settings.",
  NotFoundError: "No microphone was found.",
  NotReadableError: "The microphone is in use by another app.",
};

export const recordingMimeType = (Recorder) => FORMATS.find((type) => Recorder.isTypeSupported?.(type)) || "";

const release = (stream) => stream?.getTracks().forEach((track) => track.stop());

const NAME_PREFIX = "voice-message";
const RECORDED_NAME = /^voice-message-\d{4}(?:-\d{2}){5}\.(\w+)$/;

/** Whether an attachment was spoken into this recorder: its exact name, with
 *  the ending that goes with its type. An audio file the user attached is not,
 *  however alike its name. The bridge applies the same rule
 *  (`bridge/src/voice_message.rs`). */
export const isVoiceMessage = ({ name, mime, size }) => {
  if (size > RECORDING_MAX_BYTES) return false;
  const extension = RECORDED_NAME.exec(name || "")?.[1];
  return Boolean(extension) && EXTENSIONS[mime] === extension;
};

function recordingFile(chunks, mimeType, at) {
  const type = (mimeType || "audio/webm").split(";")[0];
  const stamp = new Date(at).toISOString().slice(0, 19).replace(/[:T]/g, "-");
  return new File(chunks, `${NAME_PREFIX}-${stamp}.${EXTENSIONS[type] || "webm"}`, { type });
}

export function createVoiceRecorder({
  mediaDevices = globalThis.navigator?.mediaDevices,
  Recorder = globalThis.MediaRecorder,
  now = Date.now,
  maxBytes = RECORDING_MAX_BYTES,
  onChange = () => {},
} = {}) {
  const supported = Boolean(mediaDevices?.getUserMedia && Recorder);
  const listeners = new Set([onChange]);
  let current = IDLE;
  let attempt = 0;
  let live = null;
  let micLease = null;

  const move = (next) => {
    const changedPhase = next.phase !== current.phase || next.error !== current.error;
    current = Object.freeze({ ...IDLE, ...next });
    if (changedPhase) listeners.forEach((listener) => listener(current));
  };

  const letGo = () => {
    const held = live;
    live = null;
    release(held?.stream);
    releaseMicrophone(micLease);
    return held;
  };

  function releaseMicrophone(lease) {
    if (micLease === lease) micLease = null;
    lease?.release();
  }

  function finish(session, interrupted) {
    if (live !== session || session.finishing) return session.finished;
    session.finishing = true;
    clearTimeout(session.limit);
    const durationMs = now() - session.startedAt;
    session.finished = new Promise((resolve) => {
      session.recorder.addEventListener("stop", () => {
        if (live === session) {
          letGo();
          const file = recordingFile(session.chunks, session.recorder.mimeType, session.startedAt);
          move(file.size
            ? { phase: "ready", recording: { file, durationMs }, interrupted, maxMs: session.maxMs }
            : { phase: "idle", error: "Nothing was recorded." });
        }
        resolve();
      }, { once: true });
    });
    if (session.recorder.state !== "inactive") session.recorder.stop();
    release(session.stream);
    releaseMicrophone(session.micLease);
    return session.finished;
  }

  function record(stream, lease, maxMs) {
    const mimeType = recordingMimeType(Recorder);
    const recorder = new Recorder(stream, mimeType ? { mimeType } : undefined);
    const session = { stream, recorder, micLease: lease, chunks: [], bytes: 0, startedAt: now(), maxMs };
    live = session;
    recorder.addEventListener("dataavailable", ({ data }) => {
      if (live !== session || !data?.size) return;
      // A chunk that would pass the cap is dropped: the file must still send.
      if (session.bytes + data.size <= maxBytes) {
        session.chunks.push(data);
        session.bytes += data.size;
      }
      if (session.bytes + data.size > maxBytes) void finish(session, true);
    });
    recorder.addEventListener("error", () => void finish(session, true));
    for (const track of stream.getAudioTracks()) {
      track.addEventListener("ended", () => void finish(session, true), { once: true });
    }
    recorder.start(CHUNK_MS);
    if (maxMs) session.limit = setTimeout(() => void finish(session, true), maxMs);
    move({ phase: "recording", startedAt: session.startedAt, maxMs });
  }

  /** The microphone's lease, or null with the reason shown. */
  function takeMicrophone() {
    const lease = supported ? acquireMicrophone("voice message") : null;
    if (lease && !lease.busy) return lease;
    move({ phase: "idle", error: lease ? `Stop the ${lease.busy} to record a message.` : "This browser cannot record audio." });
    return null;
  }

  /** `maxMs` ends the recording by itself after that long. */
  async function start({ maxMs = null } = {}) {
    if (current.phase !== "idle") return;
    const lease = takeMicrophone();
    if (!lease) return;
    micLease = lease;
    const mine = ++attempt;
    move({ phase: "requesting" });
    let stream = null;
    try {
      stream = await mediaDevices.getUserMedia({ audio: true });
      if (mine !== attempt) {
        release(stream);
        return;
      }
      record(stream, lease, maxMs);
    } catch (error) {
      release(stream);
      if (mine !== attempt) return;
      live = null;
      releaseMicrophone(lease);
      move({ phase: "idle", error: START_ERRORS[error?.name] || "Recording could not start." });
    }
  }

  const abandon = () => {
    attempt += 1;
    const held = letGo();
    clearTimeout(held?.limit);
    if (held && held.recorder.state !== "inactive") held.recorder.stop();
  };

  return {
    supported,
    state: () => current,
    stream: () => live?.stream || null,
    /** A recording outlives the composer that shows it, so each mount listens
     *  for itself and lets go when it leaves. */
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start,
    stop: () => (live ? finish(live, false) : Promise.resolve()),
    discard() {
      abandon();
      move({ phase: "idle" });
    },
    dispose: abandon,
  };
}
