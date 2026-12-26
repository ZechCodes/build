// The composer's voice mode: the microphone button, the recording that takes
// the message field's place, and the review of it before it is sent.
//
// The recorder (core/voiceRecorder.js) owns the microphone and the result, and
// outlives this view. Live dictation keeps the field open for typing. Other
// recordings cover it until they are sent, discarded or turned into text.

import { composerPartIds, readAsBase64 } from "./composer.js";
import { showDictation } from "./composerDictation.js";
import { ICON_PAUSE, ICON_PLAY, ICON_SQUARE, ICON_TRASH_2 } from "./icons.js";
import { drawLevels, keepLevels, levelsOf, watchLevels } from "./voiceLevels.js";

const TICK_MS = 200;
const RECORDS = "is-recording";
const SHOWN = "has-voice";

export function clockText(milliseconds) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

const DISCARD = `<button type="button" class="iconbtn composer-voice-discard" data-voice="discard" aria-label="Discard recording" title="Discard recording">${ICON_TRASH_2}</button>`;
const WAVE = '<canvas class="composer-voice-wave" aria-hidden="true"></canvas>';

const STOP = `<button type="button" class="iconbtn composer-voice-stop" data-voice="stop" aria-label="Stop recording" title="Stop recording">${ICON_SQUARE}</button>`;

// Discard is first in every one, away from Stop: a second tap on Stop must not
// land on it and throw the recording away.
const PANELS = {
  recording: `${DISCARD}<span class="composer-voice-time" role="timer" aria-label="Recording time">0:00</span>${WAVE}${STOP}`,
  ready: `${DISCARD}<button type="button" class="iconbtn composer-voice-play" data-voice="play"></button>${WAVE}
    <span class="composer-voice-time"></span>`,
  transcribing: `${DISCARD}<span class="composer-voice-busy" aria-hidden="true"></span>
    <span class="composer-voice-words"></span>`,
  failed: `${DISCARD}<span class="composer-voice-words is-error"></span>
    <span class="composer-voice-choices"><button type="button" class="btn mini" data-voice="sound" hidden>Use the sound</button>
    <button type="button" class="btn mini" data-voice="retry">Retry</button></span>`,
};
/** Where the focus goes when the control that had it is gone. Never Discard,
 *  which a second press of the same key would set off: a state with nothing
 *  else to press gives the focus to the panel. */
const NEXT_CONTROL = "[data-voice=stop], [data-voice=play], [data-voice=retry]";

const SPOKEN = {
  requesting: "Waiting for microphone access",
  recording: "Recording",
};

const NO_TEXT = { state: () => ({ phase: "none" }), start: () => {}, subscribe: () => () => {} };
/** What a stopped recording shows while its text is made (core/recordingText.js). */
const TEXT_PHASES = { working: "transcribing", done: "transcribing", taken: "transcribing", failed: "failed" };

const reachedLimit = ({ maxMs, recording }) => Boolean(maxMs) && recording.durationMs >= maxMs;
const workingWords = (state) => reachedLimit(state)
  ? `Stopped at the ${clockText(state.maxMs)} limit. Transcribing…` : "Transcribing…";

function playback(panel, recording, createUrl, revokeUrl) {
  const document = panel.ownerDocument;
  const button = panel.querySelector("[data-voice=play]");
  const wave = panel.querySelector("canvas");
  const time = panel.querySelector(".composer-voice-time");
  const url = createUrl(recording.file);
  const audio = document.createElement("audio");
  audio.src = url;

  const paint = () => {
    const playing = !audio.paused && !audio.ended;
    const at = audio.currentTime * 1000;
    const started = playing || (at > 0 && !audio.ended);
    button.innerHTML = playing ? ICON_PAUSE : ICON_PLAY;
    button.title = playing ? "Pause recording" : "Play recording";
    button.setAttribute("aria-label", button.title);
    time.textContent = clockText(started ? at : recording.durationMs);
    drawLevels(wave, levelsOf(recording.file), { played: started ? at / recording.durationMs : 1 });
  };
  for (const event of ["play", "pause", "timeupdate", "ended"]) audio.addEventListener(event, paint);
  paint();
  return {
    paint,
    toggle: () => (audio.paused ? audio.play().catch(paint) : audio.pause()),
    pause: () => audio.pause(),
    stop() {
      audio.pause();
      audio.removeAttribute("src");
      revokeUrl(url);
    },
  };
}

const DEFAULTS = {
  offered: () => true,
  suspended: () => false,
  readyWords: "Recording stopped. Play or discard it.",
  availability: () => ({ enabled: true, reason: "" }),
  text: NO_TEXT,
  startOptions: () => undefined,
  retry: () => {},
  sound: { offered: () => false, use: () => {} },
  onChange: () => {},
  onError: () => {},
  now: Date.now,
  watch: watchLevels,
  createUrl: (file) => URL.createObjectURL(file),
  revokeUrl: (url) => URL.revokeObjectURL(url),
};

/**
 * `upload(file, base64)` is the attachment upload the composer already uses.
 * `availability()` answers `{ enabled, reason }` for the current recipient.
 * `offered()` is false where nothing can be sent at all.
 * `suspended()` stops capture and playback while keeping the recording.
 * `readyWords` is read out for a recording that stopped.
 * `onChange()` hears every phase change, so the primary button can repaint.
 * `text` is the recording's text on its way, `retry()` asks for it again, and
 * `startOptions()` is what the recorder is started with. `sound.use()` leaves a
 * recording whose text failed as sound, where `sound.offered()`.
 */
export function mountComposerVoice(root, options) {
  const {
    ids, recorder, expansion, upload, availability, offered, suspended, readyWords, text, startOptions, retry, sound,
    onChange, onError, now, watch, createUrl, revokeUrl,
  } = { ...DEFAULTS, ...options };
  const parts = composerPartIds(ids.input);
  const mic = root.querySelector(`#${parts.mic}`);
  const panel = root.querySelector(`#${parts.voice}`);
  const spoken = root.querySelector(`#${parts.voiceStatus}`);
  const input = root.querySelector(`#${ids.input}`);
  const box = input?.closest(".composer");
  if (!mic || !panel || !box) return null;

  const said = { ...SPOKEN, ready: readyWords };
  const phaseOf = (state) => (state.phase === "ready" && TEXT_PHASES[text.state().phase]) || state.phase;
  let leave = () => {};
  let dictation = null;
  let uploaded = null;
  let levels = [];
  let pausePlayback = null;
  let wasSuspended = false;
  const keepWaveform = () => {
    const { recording } = recorder.state();
    if (recording && levels.length) keepLevels(recording.file, levels);
  };

  // The microphone never outlives the composer that shows it is on.
  function stopCapture() {
    const { phase } = recorder.state();
    if (phase === "requesting") recorder.discard();
    if (phase === "recording") void recorder.stop().then(keepWaveform);
  }

  const ENTER = {
    recording(state) {
      levels = [];
      const wave = panel.querySelector("canvas");
      const time = panel.querySelector(".composer-voice-time");
      const unwatch = watch(recorder.stream(), (level) => {
        levels.push(level);
        drawLevels(wave, levels, { live: true });
      });
      const tick = () => {
        const limit = state.maxMs ? ` / ${clockText(state.maxMs)}` : "";
        const shown = `${clockText(now() - state.startedAt)}${limit}`;
        if (time.textContent !== shown) time.textContent = shown;
      };
      const timer = setInterval(tick, TICK_MS);
      tick();
      drawLevels(wave, levels, { live: true });
      return () => {
        clearInterval(timer);
        unwatch();
        keepWaveform();
      };
    },
    ready(state) {
      const player = playback(panel, state.recording, createUrl, revokeUrl);
      pausePlayback = player.pause;
      panel.querySelector("[data-voice=play]").onclick = () => {
        if (!suspended()) player.toggle();
      };
      const view = panel.ownerDocument.defaultView;
      view.addEventListener("resize", player.paint);
      return () => {
        pausePlayback = null;
        view.removeEventListener("resize", player.paint);
        player.stop();
      };
    },
    transcribing: (state) => words(workingWords(state)),
    failed() {
      offerSound();
      return words(text.state().message);
    },
  };
  function offerSound() {
    const button = panel.querySelector("[data-voice=sound]");
    if (button) button.hidden = !sound.offered();
  }
  function words(message) {
    panel.querySelector(".composer-voice-words").textContent = message;
    spoken.textContent = message;
    return () => {};
  }

  /** Shown while it can be used, and through any recording under way. */
  const showMic = (shown) => {
    if (mic.hidden !== shown) return;
    const hadFocus = mic === root.ownerDocument.activeElement;
    mic.hidden = !shown;
    if (hadFocus && !suspended()) input.focus({ preventScroll: true });
  };

  function setMicTitle(title) {
    if (mic.title === title) return;
    mic.title = title;
    mic.setAttribute("aria-label", title);
  }

  const paintMic = ({ phase }) => {
    if (dictation) return;
    const { enabled, reason, title: action = "Record a voice message" } = availability();
    const idle = phase === "idle";
    const available = enabled && offered();
    showMic(!suspended() && (!idle || available));
    // Not `disabled`: a recording that cannot be sent keeps the button, which
    // must take focus and say why. Asked again on every repaint, so it writes
    // only what changed.
    const off = String(!available || !idle || suspended());
    if (mic.getAttribute("aria-disabled") !== off) mic.setAttribute("aria-disabled", off);
    mic.classList.toggle(RECORDS, phase === "recording");
    setMicTitle(enabled ? action : reason);
  };

  /** The microphone hands its focus to the recording it started. */
  const holdsFocus = (phase) => {
    const focused = root.ownerDocument.activeElement;
    return panel.contains(focused) || (focused === mic && phase === "recording");
  };
  const passFocusOn = (shown) => {
    if (shown) (panel.querySelector(NEXT_CONTROL) || panel).focus({ preventScroll: true });
    else expansion.focus();
  };

  const paintDictation = (phase) => {
    if (text.state().live && (phase === "recording" || phase === "transcribing")) {
      dictation ??= showDictation({ box, input, mic, spoken, expansion });
      dictation.update(phase, text.state());
      return true;
    }
    dictation?.dispose();
    dictation = null;
    return false;
  };

  const paint = (state = recorder.state()) => {
    leave();
    leave = () => {};
    const phase = phaseOf(state);
    if (paintDictation(phase)) return onChange();
    const html = PANELS[phase] || "";
    const hadFocus = holdsFocus(phase);
    panel.innerHTML = html;
    panel.hidden = !html;
    box.classList.toggle(SHOWN, Boolean(html));
    // Covered text must not be typed into or read out behind the recording.
    input.inert = Boolean(html);
    spoken.textContent = said[phase] || "";
    paintMic(state);
    if (html) {
      expansion.expand();
      const releaseHold = expansion.hold();
      const leavePhase = ENTER[phase](state);
      leave = () => { leavePhase(); releaseHold(); };
    } else {
      uploaded = null;
    }
    if (hadFocus && !suspended()) passFocusOn(html);
    if (state.error) onError(state.error);
    onChange();
  };

  mic.addEventListener("click", () => {
    if (dictation) {
      if (recorder.state().phase === "recording") void recorder.stop();
      return;
    }
    if (mic.getAttribute("aria-disabled") === "true") {
      const { enabled, reason } = availability();
      if (!enabled) onError(reason);
      return;
    }
    if (suspended() || !offered()) return;
    onError("");
    void recorder.start(startOptions());
  });
  panel.addEventListener("click", ({ target }) => {
    if (suspended()) return;
    if (target.closest("[data-voice=discard]")) recorder.discard();
    if (target.closest("[data-voice=stop]")) void recorder.stop();
    if (target.closest("[data-voice=retry]")) retry();
    if (target.closest("[data-voice=sound]")) sound.use();
  });
  const stops = [recorder.subscribe(paint), text.subscribe(() => {
    const state = recorder.state();
    if (dictation && text.state().live) dictation.update(phaseOf(state), text.state());
    else if (state.phase === "ready") paint();
  })];
  paint();

  return {
    phase: () => phaseOf(recorder.state()),
    /** Read out what a screen reader could not see happen. */
    say(message) { spoken.textContent = message; },
    discard: () => recorder.discard(),
    /** The recipient changed: the recording stays, the microphone's own
     *  availability and a failed one's choices are asked again. */
    refresh() {
      dictation?.refresh();
      paintMic(recorder.state());
      offerSound();
      const blocked = suspended();
      if (blocked === wasSuspended) return;
      wasSuspended = blocked;
      if (blocked) {
        pausePlayback?.();
        stopCapture();
      }
    },
    /** Upload the reviewed recording and answer its descriptor, or null when
     *  there is none. A retried send reuses the upload that already landed. */
    async attachment() {
      const { recording } = recorder.state();
      if (!recording) return null;
      if (uploaded?.file !== recording.file) {
        const descriptor = await upload(recording.file, await readAsBase64(recording.file));
        uploaded = { file: recording.file, descriptor };
      }
      return uploaded.descriptor;
    },
    dispose() {
      for (const stop of stops) stop();
      dictation?.dispose();
      leave();
      stopCapture();
    },
  };
}
