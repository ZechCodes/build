// Paint the pending speech in the same grid cell as the draft. Only the
// user edits the textarea until the recording settles. Even the settled part
// stays out of autosave so retrying the whole recording cannot duplicate it.
import { ICON_MIC } from "./icons.js";

const WAVE = '<span class="dictation-wave" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>';
const BUSY = '<span class="composer-voice-busy" aria-hidden="true"></span>';

function previewFor(input) {
  const doc = input.ownerDocument;
  const mirror = doc.createElement("div");
  mirror.className = "dictation-preview";
  const draft = doc.createElement("span");
  draft.setAttribute("aria-hidden", "true");
  const settled = doc.createElement("span");
  const partial = doc.createElement("span");
  partial.className = "dictation-partial";
  mirror.append(draft, settled, partial);
  input.after(mirror);

  // Follow the latest speech until the writer puts their caret in the
  // draft. Then the field itself decides which line has to be in view.
  const scroll = () => {
    mirror.scrollTop = doc.activeElement === input ? input.scrollTop : mirror.scrollHeight;
  };
  const resize = globalThis.ResizeObserver && new ResizeObserver(scroll);
  resize?.observe(mirror);
  const updateDraft = () => {
    const value = input.value;
    const prefix = value && !/\s$/.test(value) ? value + " " : value;
    if (draft.textContent === prefix) return;
    draft.textContent = prefix;
    scroll();
  };
  const events = ["scroll", "focus", "blur"];
  for (const event of events) input.addEventListener(event, scroll);
  input.addEventListener("input", updateDraft);
  updateDraft();

  return {
    updateDraft,
    show({ settled: fixed = "", partial: tail = "" }) {
      const prefix = fixed && tail ? fixed + " " : fixed;
      if (settled.textContent !== prefix) settled.textContent = prefix;
      else if (partial.textContent === tail) return;
      partial.textContent = tail;
      scroll();
    },
    dispose() {
      resize?.disconnect();
      for (const event of events) input.removeEventListener(event, scroll);
      input.removeEventListener("input", updateDraft);
      mirror.remove();
    },
  };
}

export function showDictation({ box, input, mic, spoken, expansion }) {
  expansion.expand();
  const release = expansion.hold();
  box.classList.add("is-dictating");
  const preview = previewFor(input);
  mic.hidden = false;
  let listening = null;
  let interrupted = false;
  function paintMic(active) {
    listening = active;
    mic.classList.toggle("is-recording", active);
    mic.setAttribute("aria-pressed", String(active));
    mic.setAttribute("aria-disabled", String(!active));
    mic.title = active ? "Stop dictation" : "Finishing dictation";
    mic.setAttribute("aria-label", mic.title);
    mic.innerHTML = active ? WAVE : BUSY;
    spoken.textContent = active ? "Listening. Press again to stop dictation." : "Finishing dictation.";
  }
  return {
    refresh: preview.updateDraft,
    update(phase, words) {
      const active = phase === "recording";
      if (active !== listening) paintMic(active);
      if (active) mic.style.setProperty("--dictation-level", String(words.level || 0));
      if (active && words.interrupted && !interrupted) {
        interrupted = true;
        mic.title = "Stop dictation and retry transcription";
        spoken.textContent = "Still recording. Dictation will retry when you stop.";
      }
      preview.show(words);
    },
    dispose() {
      preview.dispose();
      release();
      box.classList.remove("is-dictating");
      mic.removeAttribute("aria-pressed");
      mic.style.removeProperty("--dictation-level");
      mic.innerHTML = ICON_MIC;
    },
  };
}
