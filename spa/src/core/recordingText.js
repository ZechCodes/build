// The text of a recording on its way: one per recorder, and like the recording
// it outlives the view that shows it. Leaving a task while its recording is
// being transcribed loses neither.

import { readAsBase64 } from "./composer.js";
import { runTranscription } from "./transcriptionJob.js";
import { recordingAsWav } from "./wavRecording.js";

/** `none`, then `working`, then `failed` with why, or `done` until a view
 *  takes the text, then `taken` until the recording itself is given up. `sound`
 *  is a recording that is to stay one. */
const NONE = Object.freeze({ phase: "none", message: "", code: "" });

const texts = new WeakMap();

async function transcribed(file, call, signal) {
  const wav = await recordingAsWav(file);
  return runTranscription(call, { audio: await readAsBase64(wav), signal });
}

function createRecordingText(recorder, transcribe) {
  const listeners = new Set();
  let current = NONE;
  let text = "";
  let running = null;

  const move = (next) => {
    current = Object.freeze({ ...NONE, ...next });
    for (const listener of [...listeners]) listener(current);
  };

  const reset = () => {
    running?.abort();
    running = null;
    text = "";
    if (current.phase !== "none") move({ phase: "none" });
  };

  async function start(call) {
    const file = recorder.state().recording?.file;
    if (!file || running) return;
    const mine = running = new AbortController();
    move({ phase: "working" });
    let next;
    try {
      const answer = (await transcribe(file, call, mine.signal)).trim();
      next = answer ? { phase: "done" } : { phase: "failed", message: "No speech was heard in the recording.", code: "no_speech" };
      if (running === mine) text = answer;
    } catch (error) {
      next = { phase: "failed", message: error.message || String(error), code: error.code || "" };
    }
    if (running !== mine) return;
    running = null;
    move(next);
  }

  // The recording was sent or discarded: its text is not wanted any more.
  recorder.subscribe(({ phase }) => { if (phase !== "ready") reset(); });

  return {
    state: () => current,
    start,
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

export function recordingTextFor(recorder, transcribe = transcribed) {
  if (!texts.has(recorder)) texts.set(recorder, createRecordingText(recorder, transcribe));
  return texts.get(recorder);
}

/** Put `text` after whatever `field` holds, as if it had been typed there, so
 *  the composer around it saves and paints the draft as it does any other. */
export function addToDraft(field, text) {
  const draft = field.value;
  const gap = draft && !/\s$/.test(draft) ? " " : "";
  field.setSelectionRange(draft.length, draft.length);
  field.dispatchEvent(new Event("beforeinput", { bubbles: true }));
  field.value = `${draft}${gap}${text}`;
  field.dispatchEvent(new Event("input", { bubbles: true }));
}
