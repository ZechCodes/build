// The text of a recording on its way: one per recorder, and like the recording
// it outlives the view that shows it. Leaving a task while its recording is
// being transcribed loses neither.

import { readAsBase64 } from "./composer.js";
import { streamTranscription } from "./liveTranscription.js";
import { runTranscription } from "./transcriptionJob.js";
import { recordingAsWav } from "./wavRecording.js";

/** `none`, then `working`, then `failed` with why, or `done` until a view
 *  takes the text, then `taken` until the recording itself is given up. `sound`
 *  is a recording that is to stay one. */
const NONE = Object.freeze({ phase: "none", message: "", code: "" });

const texts = new WeakMap();

async function transcribed(file, call, signal, skipSamples = 0) {
  const wav = await recordingAsWav(file, undefined, skipSamples);
  if (!wav || signal.aborted) return "";
  const audio = await readAsBase64(wav);
  return signal.aborted ? "" : runTranscription(call, { audio, signal });
}

function failure(error) {
  return { phase: "failed", message: error.message || String(error), code: error.code || "" };
}

function createRecordingText(recorder, transcribe, openStream) {
  const listeners = new Set();
  let current = NONE;
  let text = "";
  let running = null;
  let live = null;
  let pinned = null;
  let committed = null;

  const move = (next) => {
    current = Object.freeze({ ...NONE, ...next });
    for (const listener of [...listeners]) listener(current);
  };

  const reset = () => {
    running?.abort();
    running = null;
    text = "";
    live?.cancel();
    live = null;
    if (recorder.state().phase !== "ready") {
      pinned = null;
      committed = null;
    }
    if (current.live || current.phase !== "none") move({ phase: "none" });
  };

  function preview({ settled, partial, settled_samples, level, interrupted }) {
    if (interrupted) return move({ ...current, interrupted: true });
    if (level !== undefined) return move({ ...current, level });
    if (settled && Number.isSafeInteger(settled_samples) && settled_samples > 0) {
      committed = { settled, settled_samples };
    }
    move({ ...current, settled, partial });
  }

  // Called synchronously from the microphone press. Freeze the destination
  // for this recording, including any whole-file retry after reconnecting.
  function listen(choice) {
    if (!choice.live?.() || live) return;
    const call = choice.call;
    const stream = openStream(call, (update) => {
      if (live === stream) preview(update);
    });
    if (!stream) return;
    live = stream;
    pinned = call;
    move({ live: true, settled: "", partial: "", level: 0 });
  }

  async function recognize(file, call, signal) {
    const words = await live?.finish(recorder.state().recording.durationMs);
    if (signal.aborted || words) return words || "";
    const whole = await transcribe(file, call, signal);
    if (!committed || signal.aborted || whole.startsWith(committed.settled)) return whole;
    // The whole file can read differently without the pause cuts. Preserve
    // the exact words already shown and recover only the remaining speech.
    const { settled, settled_samples } = committed;
    try {
      const tail = await transcribe(file, call, signal, settled_samples);
      return [settled, tail].filter(Boolean).join(" ");
    } catch (error) {
      if (error.code === "no_speech") return settled;
      throw error;
    }
  }

  function result(answer) {
    if (!answer) return { phase: "failed", message: "No speech was heard in the recording.", code: "no_speech" };
    return live ? { ...current, phase: "done", settled: answer, partial: "" } : { phase: "done" };
  }

  async function start(call) {
    const file = recorder.state().recording?.file;
    if (!file || running) return;
    const mine = running = new AbortController();
    move(live ? { ...current, phase: "working" } : { phase: "working" });
    let next;
    try {
      const answer = (await recognize(file, pinned || call, mine.signal)).trim();
      next = result(answer);
      if (running === mine) text = answer;
    } catch (error) {
      next = failure(error);
    }
    if (running !== mine) return;
    running = null;
    live = null;
    move(next);
  }

  // The recording was sent or discarded: its text is not wanted any more.
  recorder.subscribe(({ phase }) => {
    if (phase === "idle") reset();
    if (phase === "recording") live?.start(recorder.stream());
    if (phase === "ready" && live) void start(pinned);
  });

  return {
    state: () => current,
    start,
    listen,
    reset,
    /** Leave it a recording, though its text failed. */
    keep() { if (current.phase === "failed") move({ phase: "sound" }); },
    /** The finished text, once: the view that gets it puts it in its field. */
    take() {
      if (current.phase !== "done") return "";
      const taken = text;
      text = "";
      current = Object.freeze({ ...NONE, phase: "taken" });
      return taken;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export function recordingTextFor(recorder, transcribe = transcribed, openStream = streamTranscription) {
  if (!texts.has(recorder)) texts.set(recorder, createRecordingText(recorder, transcribe, openStream));
  return texts.get(recorder);
}

/** Put `text` after whatever `field` holds, as if it had been typed there, so
 *  the composer around it saves and paints the draft as it does any other. */
export function addToDraft(field, text, preserveSelection = false) {
  const { selectionStart, selectionEnd, selectionDirection } = field;
  const draft = field.value;
  const gap = draft && !/\s$/.test(draft) ? " " : "";
  field.setSelectionRange(draft.length, draft.length);
  field.dispatchEvent(new Event("beforeinput", { bubbles: true }));
  field.value = `${draft}${gap}${text}`;
  if (preserveSelection) field.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}
