import {
  ICON_EXIT_FULLSCREEN, ICON_FULLSCREEN, ICON_PAUSE, ICON_PLAY, ICON_REPEAT,
  ICON_VOLUME, ICON_VOLUME_MUTED,
} from "./icons.js";
import { prefersReducedMotion } from "./motionSettings.js";
import { esc } from "./text.js";

const LOOP_KEY = "build.video.loop";
const HIDE_AFTER_MS = 2000;

export function videoPlayerHtml(className) {
  return `<div class="video-player"><video class="${esc(className)}" playsinline preload="metadata"></video></div>`;
}

function readLoop(view) {
  try { return view.localStorage.getItem(LOOP_KEY) === "true"; }
  catch { return false; }
}

function saveLoop(view, loop) {
  try { view.localStorage.setItem(LOOP_KEY, String(loop)); }
  catch { /* The player's loop toggle still works when storage is unavailable. */ }
}

const icon = (svg) => `<span class="video-player-icon" aria-hidden="true">${svg}</span>`;
const playing = (video) => !video.paused && !video.ended;
const muted = (video) => video.muted || video.volume === 0;
const durationOf = (video) => Number.isFinite(video.duration) ? video.duration : 0;

function makeControls(player) {
  const controls = player.ownerDocument.createElement("div");
  controls.className = "video-player-controls";
  controls.setAttribute("role", "group");
  controls.setAttribute("aria-label", "Playback controls");
  controls.innerHTML = `
    <div class="video-player-bars">
      <div class="video-player-scrub">
        <input class="video-player-seek" type="range" min="0" step="any" aria-label="Seek" aria-keyshortcuts="ArrowLeft ArrowRight">
        <span class="video-player-time"></span>
      </div>
      <div class="video-player-actions">
        <button type="button" data-player-action="play" aria-keyshortcuts="Space K"></button>
        <button type="button" data-player-action="mute" aria-keyshortcuts="M"></button>
        <input class="video-player-volume" type="range" min="0" max="1" step="0.05" aria-label="Volume">
        <button type="button" data-player-action="loop" aria-label="Loop" aria-keyshortcuts="L">${icon(ICON_REPEAT)}</button>
        <button type="button" data-player-action="fullscreen" aria-keyshortcuts="F"></button>
      </div>
    </div>`;
  player.append(controls);
  const action = (name) => controls.querySelector(`[data-player-action="${name}"]`);
  return {
    controls, play: action("play"), mute: action("mute"), loop: action("loop"), fullscreen: action("fullscreen"),
    seek: controls.querySelector(".video-player-seek"), time: controls.querySelector(".video-player-time"),
    volume: controls.querySelector(".video-player-volume"),
  };
}

function paintButton(button, label, svg, extra = "") {
  if (button.getAttribute("aria-label") === label) return;
  button.setAttribute("aria-label", label);
  button.title = label;
  button.innerHTML = icon(svg) + extra;
}

function timeLabel(seconds) {
  const whole = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(whole / 60);
  const tail = String(whole % 60).padStart(2, "0");
  if (minutes < 60) return `${minutes}:${tail}`;
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${tail}`;
}

function paintProgress({ seek, time }) {
  let priorDuration;
  let elapsedSecond;
  let totalSecond;
  return (position, duration) => {
    if (duration !== priorDuration) {
      priorDuration = duration;
      seek.disabled = duration <= 0;
      seek.max = String(duration);
    }
    const value = String(position);
    const fill = `${duration ? position / duration * 100 : 0}%`;
    if (seek.value !== value) seek.value = value;
    if (seek.style.getPropertyValue("--video-range-position") !== fill) {
      seek.style.setProperty("--video-range-position", fill);
    }

    const elapsed = Math.floor(position);
    const total = Math.floor(duration);
    if (elapsed === elapsedSecond && total === totalSecond) return;
    elapsedSecond = elapsed;
    totalSecond = total;
    const elapsedLabel = timeLabel(elapsed);
    const totalLabel = timeLabel(total);
    seek.setAttribute("aria-valuetext", `${elapsedLabel} of ${totalLabel}`);
    time.textContent = `${elapsedLabel} / ${totalLabel}`;
  };
}

function wireProgressFrames(video, paint, motion, on) {
  const doc = video.ownerDocument;
  const view = doc.defaultView;
  let frame = null;
  let advancing;
  let visible = true;
  const canAdvance = () => playing(video) && video.readyState >= video.HAVE_FUTURE_DATA;
  const shouldAnimate = () => visible && advancing && playing(video) && !doc.hidden && !motion?.matches;
  const stop = () => {
    if (frame !== null) view.cancelAnimationFrame(frame);
    frame = null;
  };
  const tick = () => {
    frame = null;
    update();
  };
  const update = () => {
    paint();
    if (!shouldAnimate()) stop();
    else frame ??= view.requestAnimationFrame(tick);
  };
  const setAdvancing = (active) => {
    advancing = active;
    update();
  };
  for (const event of ["waiting", "seeking", "pause", "ended", "emptied"]) {
    on(video, event, () => setAdvancing(false));
  }
  on(video, "playing", () => setAdvancing(true));
  on(video, "seeked", () => setAdvancing(canAdvance()));
  on(doc, "visibilitychange", update);
  if (motion) on(motion, "change", update);
  setAdvancing(canAdvance());
  return {
    stop,
    setVisible(shown) {
      if (visible === shown) return;
      visible = shown;
      update();
    },
  };
}

function wireProgress(video, ui, motion, on) {
  const doc = video.ownerDocument;
  const paint = paintProgress(ui);
  let pointer = null;
  const sync = () => {
    if (pointer === null) paint(video.currentTime, durationOf(video));
  };
  const seekTo = (seconds) => {
    const duration = durationOf(video);
    if (!duration) return;
    const position = Math.max(0, Math.min(seconds, duration));
    video.currentTime = position;
    paint(position, duration);
  };
  const finishDrag = () => {
    pointer = null;
    sync();
  };
  const releasePointer = (event) => {
    if (event.pointerId === pointer) finishDrag();
  };
  on(ui.seek, "pointerdown", (event) => { pointer = event.pointerId; });
  on(doc, "pointerup", releasePointer, true);
  on(doc, "pointercancel", releasePointer, true);
  on(doc.defaultView, "blur", finishDrag);
  on(ui.seek, "input", () => seekTo(Number(ui.seek.value)));
  for (const event of ["loadedmetadata", "durationchange", "timeupdate"]) on(video, event, sync);
  return { seekTo, ...wireProgressFrames(video, sync, motion, on) };
}

const POINTER_FOCUS = "video-player-pointer-focus";

function wirePointerFocus(player, visibility, on) {
  const doc = player.ownerDocument;
  on(player, "pointerdown", () => player.classList.add(POINTER_FOCUS));
  on(doc, "keydown", () => {
    const hadPointerFocus = player.classList.contains(POINTER_FOCUS);
    player.classList.remove(POINTER_FOCUS);
    if (hadPointerFocus && player.contains(doc.activeElement)) visibility.reveal();
  }, true);
}

function controlsVisibility(player, video, progress) {
  let timer;
  const stop = () => clearTimeout(timer);
  const reveal = () => {
    stop();
    player.classList.remove("video-player-controls-hidden");
    progress.setVisible(true);
    if (!playing(video) || player.classList.contains("video-player-autoplay-muted")) return;
    timer = setTimeout(() => {
      if (!player.classList.contains(POINTER_FOCUS)
        && (player.matches(":focus-visible") || player.querySelector(":focus-visible"))) return;
      player.classList.add("video-player-controls-hidden");
      progress.setVisible(false);
    }, HIDE_AFTER_MS);
  };
  return { reveal, stop };
}

async function tryPlay(video) {
  try { await video.play(); }
  catch (error) { return error; }
  return null;
}

function playback(video, showAutoplayMute) {
  // A close or explicit play/pause takes precedence over a pending autoplay.
  let request = 0;
  const pause = () => {
    request += 1;
    video.pause();
  };
  return {
    pause,
    toggle() {
      if (playing(video)) pause();
      else {
        request += 1;
        void tryPlay(video);
      }
    },
    async autoplay() {
      const started = ++request;
      const audible = await tryPlay(video);
      if (started !== request || audible?.name !== "NotAllowedError") return;
      video.muted = true;
      showAutoplayMute(true);
      const silent = await tryPlay(video);
      if (started !== request || !silent) return;
      video.muted = false;
      showAutoplayMute(false);
    },
  };
}

function wireFullscreen(video, player, button, on) {
  const doc = player.ownerDocument;
  const native = typeof player.requestFullscreen !== "function" && typeof video.webkitEnterFullscreen === "function";
  let nativeOpen = false;
  const open = () => native ? nativeOpen : doc.fullscreenElement === player;
  const sync = () => {
    if (open()) paintButton(button, "Exit fullscreen", ICON_EXIT_FULLSCREEN);
    else paintButton(button, "Fullscreen", ICON_FULLSCREEN);
  };
  const toggle = async () => {
    try {
      if (native) {
        if (open()) video.webkitExitFullscreen();
        else video.webkitEnterFullscreen();
      } else if (open()) await doc.exitFullscreen();
      else await player.requestFullscreen();
    } catch { /* A fullscreen request can be denied by the browser. */ }
  };
  on(video, "webkitbeginfullscreen", () => { nativeOpen = true; sync(); });
  on(video, "webkitendfullscreen", () => { nativeOpen = false; sync(); });
  on(doc, "fullscreenchange", sync);
  sync();
  return toggle;
}

// Give buttons their normal Space activation and the volume slider its arrows.
function hasNativeShortcut(event, arrow, volume) {
  return (event.key === " " && event.target.closest("button")) || (arrow && event.target === volume);
}

function wireShortcuts(player, actions, volume, on) {
  on(player, "keydown", (event) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    const key = event.key.toLowerCase();
    const arrow = key.startsWith("arrow");
    if (hasNativeShortcut(event, arrow, volume)) return;
    const action = Object.hasOwn(actions, key) ? actions[key] : null;
    if (!action) return;
    event.preventDefault();
    if (arrow || !event.repeat) action();
  });
}

// Some browsers accept volume writes but leave volume under device control.
function canSetVolume(doc) {
  const probe = doc.createElement("video");
  const target = probe.volume === 1 ? 0.5 : 1;
  try {
    probe.volume = target;
    return probe.volume === target;
  } catch { return false; }
}

function wireVolume(video, player, ui, visibility, on) {
  ui.volume.hidden = !canSetVolume(video.ownerDocument);
  const syncMute = () => {
    const silent = muted(video);
    if (!silent) player.classList.remove("video-player-autoplay-muted");
    paintButton(ui.mute, silent ? "Unmute" : "Mute", silent ? ICON_VOLUME_MUTED : ICON_VOLUME,
      '<span class="video-player-unmute" aria-hidden="true">Unmute</span>');
    ui.volume.value = String(video.volume);
    ui.volume.style.setProperty("--video-range-position", `${video.volume * 100}%`);
    ui.volume.setAttribute("aria-valuetext", `${Math.round(video.volume * 100)}%`);
  };
  const showAutoplayMute = (show) => {
    player.classList.toggle("video-player-autoplay-muted", show);
    syncMute();
    visibility.reveal();
  };
  const toggleMute = () => {
    video.muted = !muted(video);
    if (video.volume === 0) video.volume = 1;
    showAutoplayMute(false);
  };
  const setVolume = () => {
    video.volume = Number(ui.volume.value);
    video.muted = false;
    showAutoplayMute(false);
  };
  on(video, "volumechange", syncMute);
  on(ui.volume, "input", setVolume);
  on(ui.mute, "click", toggleMute);
  syncMute();
  return { toggleMute, showAutoplayMute };
}

/** Mount controls on the wrapper of a sourced video. The caller owns its source. */
export function bindVideoPlayer(video) {
  const player = video.parentElement;
  const view = video.ownerDocument.defaultView;
  const ui = makeControls(player);
  const listeners = new view.AbortController();
  const on = (element, event, handle, capture = false) =>
    element.addEventListener(event, handle, { capture, signal: listeners.signal });
  const motion = view.matchMedia?.("(prefers-reduced-motion: reduce)");
  const progress = wireProgress(video, ui, motion, on);
  const visibility = controlsVisibility(player, video, progress);
  const { toggleMute, showAutoplayMute } = wireVolume(video, player, ui, visibility, on);
  const playerPlayback = playback(video, showAutoplayMute);
  const syncPlayback = () => {
    if (playing(video)) paintButton(ui.play, "Pause", ICON_PAUSE);
    else paintButton(ui.play, "Play", ICON_PLAY);
    visibility.reveal();
  };
  const syncLoop = () => ui.loop.setAttribute("aria-pressed", String(video.loop));
  const toggleLoop = () => {
    video.loop = !video.loop;
    saveLoop(view, video.loop);
    syncLoop();
  };
  const toggleFullscreen = wireFullscreen(video, player, ui.fullscreen, on);

  video.controls = false;
  video.playsInline = true;
  video.loop = readLoop(view);
  player.tabIndex = 0;
  player.setAttribute("role", "group");
  player.setAttribute("aria-label", video.getAttribute("aria-label") || "Video player");
  wirePointerFocus(player, visibility, on);
  for (const event of ["play", "pause", "ended"]) on(video, event, syncPlayback);
  for (const event of ["pointermove", "pointerdown", "focusin", "focusout"]) on(player, event, visibility.reveal);
  on(video, "click", () => {
    player.focus({ preventScroll: true });
    playerPlayback.toggle();
  });
  on(ui.play, "click", playerPlayback.toggle);
  on(ui.loop, "click", toggleLoop);
  on(ui.fullscreen, "click", toggleFullscreen);
  wireShortcuts(player, {
    " ": playerPlayback.toggle, k: playerPlayback.toggle, m: toggleMute, l: toggleLoop, f: toggleFullscreen,
    arrowleft: () => progress.seekTo(video.currentTime - 5),
    arrowright: () => progress.seekTo(video.currentTime + 5),
  }, ui.volume, on);

  syncPlayback();
  syncLoop();
  if (!prefersReducedMotion()) void playerPlayback.autoplay();
  return () => {
    listeners.abort();
    visibility.stop();
    progress.stop();
    playerPlayback.pause();
    ui.controls.remove();
    player.classList.remove("video-player-controls-hidden", "video-player-autoplay-muted", POINTER_FOCUS);
    player.removeAttribute("tabindex");
    player.removeAttribute("role");
    player.removeAttribute("aria-label");
  };
}
