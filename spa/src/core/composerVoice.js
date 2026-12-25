// The composer's voice mode: the microphone button, the recording that takes
// the message field's place, and the review of it before it is sent.
//
// The recorder (core/voiceRecorder.js) owns the microphone and the result, and
// outlives this view. The message field is covered, never removed, so the text
// draft is there again when the recording is sent or discarded.

import { composerPartIds, readAsBase64 } from "./composer.js";
import { ICON_PAUSE, ICON_PLAY, ICON_TRASH_2 } from "./icons.js";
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

const PANELS = {
  recording: `<span class="composer-voice-dot" aria-hidden="true"></span>
    <span class="composer-voice-time" role="timer" aria-label="Recording time">0:00</span>${WAVE}${DISCARD}`,
  ready: `<button type="button" class="iconbtn composer-voice-play" data-voice="play"></button>${WAVE}
    <span class="composer-voice-time"></span>${DISCARD}`,
};

const SPOKEN = {
  requesting: "Waiting for microphone access",
  recording: "Recording",
  ready: "Recording stopped. Play, discard or send it.",
};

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
    stop() {
      audio.pause();
      audio.removeAttribute("src");
      revokeUrl(url);
    },
  };
}

const DEFAULTS = {
  offered: () => true,
  availability: () => ({ enabled: true, reason: "" }),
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
 * `onChange()` hears every phase change, so the primary button can repaint.
 */
export function mountComposerVoice(root, options) {
  const {
    ids, recorder, expansion, upload, availability, offered, onChange, onError, now, watch, createUrl, revokeUrl,
  } = { ...DEFAULTS, ...options };
  const parts = composerPartIds(ids.input);
  const mic = root.querySelector(`#${parts.mic}`);
  const panel = root.querySelector(`#${parts.voice}`);
  const spoken = root.querySelector(`#${parts.voiceStatus}`);
  const input = root.querySelector(`#${ids.input}`);
  const box = input?.closest(".composer");
  if (!mic || !panel || !box) return null;

  let leave = () => {};
  let uploaded = null;
  let levels = [];
  const keepWaveform = () => {
    const { recording } = recorder.state();
    if (recording && levels.length) keepLevels(recording.file, levels);
  };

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
        const text = clockText(now() - state.startedAt);
        if (time.textContent !== text) time.textContent = text;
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
      panel.querySelector("[data-voice=play]").onclick = player.toggle;
      const view = panel.ownerDocument.defaultView;
      view.addEventListener("resize", player.paint);
      return () => {
        view.removeEventListener("resize", player.paint);
        player.stop();
      };
    },
  };

  /** Shown while it can be used, and through any recording under way. */
  const showMic = (shown) => {
    if (mic.hidden !== shown) return;
    const hadFocus = mic === root.ownerDocument.activeElement;
    mic.hidden = !shown;
    if (hadFocus) input.focus({ preventScroll: true });
  };

  const paintMic = ({ phase }) => {
    const { enabled, reason } = availability();
    const idle = phase === "idle";
    const title = enabled ? "Record a voice message" : reason;
    showMic(!idle || (enabled && offered()));
    // Not `disabled`: a recording that cannot be sent keeps the button, which
    // must take focus and say why. Asked again on every repaint, so it writes
    // only what changed.
    const off = String(!enabled || !idle);
    if (mic.getAttribute("aria-disabled") !== off) mic.setAttribute("aria-disabled", off);
    mic.classList.toggle(RECORDS, phase === "recording");
    if (mic.title !== title) {
      mic.title = title;
      mic.setAttribute("aria-label", title);
    }
  };

  const paint = (state = recorder.state()) => {
    leave();
    leave = () => {};
    const html = PANELS[state.phase] || "";
    const hadFocus = panel.contains(root.ownerDocument.activeElement);
    panel.innerHTML = html;
    panel.hidden = !html;
    box.classList.toggle(SHOWN, Boolean(html));
    // Covered text must not be typed into or read out behind the recording.
    input.inert = Boolean(html);
    spoken.textContent = SPOKEN[state.phase] || "";
    paintMic(state);
    if (html) {
      expansion.expand();
      const releaseHold = expansion.hold();
      const leavePhase = ENTER[state.phase](state);
      leave = () => { leavePhase(); releaseHold(); };
    } else {
      uploaded = null;
      if (hadFocus) expansion.focus();
    }
    if (state.error) onError(state.error);
    onChange();
  };

  mic.addEventListener("click", () => {
    if (mic.getAttribute("aria-disabled") === "true") {
      const { enabled, reason } = availability();
      if (!enabled) onError(reason);
      return;
    }
    onError("");
    void recorder.start();
  });
  panel.addEventListener("click", ({ target }) => {
    if (target.closest("[data-voice=discard]")) recorder.discard();
  });
  const unsubscribe = recorder.subscribe(paint);
  paint();

  return {
    phase: () => recorder.state().phase,
    stop: () => recorder.stop(),
    discard: () => recorder.discard(),
    /** The recipient changed: the recording stays, the microphone's own
     *  availability is asked again. */
    refresh: () => paintMic(recorder.state()),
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
      unsubscribe();
      leave();
      // The microphone never outlives the composer that shows it is on.
      if (recorder.state().phase === "requesting") recorder.discard();
      else void recorder.stop().then(keepWaveform);
    },
  };
}
