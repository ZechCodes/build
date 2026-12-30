import startVoiceIcon from "./startVoice.svg?raw";
import micIcon from "lucide-static/icons/mic.svg?raw";
import micOffIcon from "lucide-static/icons/mic-off.svg?raw";
import handIcon from "lucide-static/icons/hand.svg?raw";
import chevronIcon from "lucide-static/icons/chevron-down.svg?raw";
import alertIcon from "lucide-static/icons/circle-alert.svg?raw";
import { appSettingsRoute } from "../appSettingsRoute.js";
import { hashFromRoute } from "../router.js";
import { OPEN_MIC_PROMPT } from "./controlMenu.js";
import { mountPressControl } from "./pressControl.js";
import { mountVoiceDetails } from "./tray.js";

const holdHelp = "Keep listening but wait to speak until I release Hold.";
const button = (action, label, icon, attributes = "") =>
  `<button type="button" class="voice-iconbtn" data-voice-action="${action}" aria-label="${label}" title="${label}" ${attributes}>${icon}</button>`;
const waveHtml = `<span class="voice-wave" aria-hidden="true">${"<span></span>".repeat(8)}</span>`;
const micHtml = `<span class="voice-mic" aria-hidden="true">
  <span class="voice-mic-outline">${micIcon}</span><span class="voice-mic-fill">${micIcon}</span>
  <span class="voice-mic-off">${micOffIcon}</span></span>`;
/** Offers an answer to what voice heard and took to be for someone else. */
const ignoredHtml = `<div class="voice-ignored" hidden><span class="voice-ignored-text">Was that for voice?</span>
  <button type="button" class="voice-answer" data-voice-action="answer" title="Answer what voice just heard"><span>Answer</span></button></div>`;
const stopHtml = '<span class="voice-stop-square" aria-hidden="true"></span>';
const settingsHtml = button("settings", "Voice input settings", chevronIcon, 'aria-haspopup="dialog" aria-expanded="false"');
const holdHtml = button("hold", "Hold voice", handIcon, `aria-pressed="false" aria-description="${holdHelp}"`);

function detailsHtml() {
  const settings = hashFromRoute(appSettingsRoute("voice-agent"));
  return `<section id="voice-tray" class="voice-tray" role="dialog" aria-label="Voice controls" hidden>
    <div class="voice-tray-modes" role="group" aria-label="Microphone mode">
      <button type="button" class="btn" data-voice-mode="open" aria-pressed="false">Open mic</button>
      <button type="button" class="btn" data-voice-mode="ptt" aria-pressed="false">Push to talk</button>
    </div>
    <div class="voice-open-mic-confirm" hidden>
      <p>${OPEN_MIC_PROMPT}</p>
      <button type="button" class="btn primary" data-voice-confirm-open>Switch to open mic</button>
      <button type="button" class="btn" data-voice-cancel-open>Cancel</button>
    </div>
    ${ignoredHtml}
    <p class="voice-talk-cue" hidden></p>
    <button type="button" class="voice-talk" data-voice-action="press-large" hidden>${micIcon} Hold to talk</button>
    <div class="voice-tray-tools">${holdHtml}<a href="${settings}" class="btn">Voice settings</a></div>
  </section>`;
}

function controlsHtml(phone) {
  const pressed = 'aria-pressed="false"';
  return `<div class="voice-controls" role="group" aria-label="Voice agent">
    ${button("start", "Start voice", startVoiceIcon)}
    ${button("error", "Voice session ended. Show details", alertIcon, 'aria-haspopup="dialog" hidden')}
    <div class="voice-active" hidden>
      ${phone ? "" : ignoredHtml}
      ${phone ? button("more", "Open voice controls", `${waveHtml}${chevronIcon}`, 'aria-controls="voice-tray" aria-expanded="false"') : waveHtml}
      <span class="voice-input-control">
        ${button("mute", "Mute microphone", micHtml, pressed)}
        ${phone ? "" : button("press", "Hold to talk", micHtml, "hidden") + settingsHtml}
      </span>
      ${phone ? "" : holdHtml}
      ${button("stop", "Stop voice", stopHtml)}
    </div></div>
    ${phone ? detailsHtml() : ""}`;
}

/** Above the button, where a thumb on it doesn't cover the words. */
function talkCue(state) {
  if (!state.pressed) return "";
  return state.opening ? "Wait…" : "Talk now";
}

const running = (state) => state.connection === "live" || state.connection === "opening";
const micMuted = (state) => state.muted || state.mode === "open" && state.mic === "muted";
const level = (value) => Math.max(0, Math.min(1, Number(value) || 0));
const barShape = [0.45, 0.8, 0.63, 1, 0.87, 0.54, 0.71, 0.36];

function accessibleLabel(button, label) {
  if (button.getAttribute("aria-label") !== label) button.setAttribute("aria-label", label);
  if (button.title !== label) button.title = label;
}

function paintButtons(controls, state, blocked) {
  const { start, error, mute, hold, settings, answer } = controls;
  const active = running(state);
  start.hidden = active || state.connection === "failed";
  start.disabled = blocked || state.canStart === false;
  accessibleLabel(start, state.canStart === false ? "Voice provider unavailable" : "Start voice");
  error.hidden = state.connection !== "failed";
  error.disabled = blocked;
  const muted = micMuted(state);
  mute.setAttribute("aria-pressed", String(muted));
  accessibleLabel(mute, muted ? "Unmute microphone" : "Mute microphone");
  hold.setAttribute("aria-pressed", String(state.hold));
  hold.title = holdHelp;
  hold.disabled = blocked || state.connection === "opening";
  if (settings) settings.disabled = hold.disabled;
  answer.disabled = blocked;
}

/** Where the focus goes when its control goes away. After Answer that is never
 *  Stop, which a second Enter would press. */
function nextFocus(focused, controls, press) {
  if (focused === controls.answer) return [controls.mute, controls.settings];
  return [focused === controls["ptt-mode"] && !press.hidden ? press : controls.stop];
}

function moveFocus(active, controls, fallbacks) {
  if (!active?.closest("[hidden]") || ![active, document.body].includes(document.activeElement)) return;
  const target = [controls.start, controls.error, ...fallbacks].find(button => button && !button.disabled && !button.closest("[hidden]"));
  target?.focus({ preventScroll: true });
}

/** A sheet can close on pointerdown. Keep the two buttons in this slot in
 *  place until the click reaches the one that was pressed. */
function mountInputChoice(group, controls) {
  const { mute, press } = controls;
  if (!press) return null;
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  const capture = { ...options, capture: true };
  let showPress = false;
  let pointer;
  let afterUp;

  function sync() {
    if (pointer !== undefined) return;
    mute.hidden = showPress;
    press.hidden = !showPress;
  }

  function finish() {
    if (pointer === undefined) return;
    clearTimeout(afterUp);
    afterUp = undefined;
    pointer = undefined;
    const focused = group.ownerDocument.activeElement;
    sync();
    if (group.contains(focused)) moveFocus(focused, controls, [controls.stop]);
  }

  window.addEventListener("pointerdown", event => {
    if (!event.isPrimary || event.button !== 0 || !event.composedPath().includes(group)) return;
    clearTimeout(afterUp);
    afterUp = undefined;
    pointer = event.pointerId;
  }, capture);
  window.addEventListener("pointerup", event => {
    // A drag can end without a click. Give a click from this release its turn first.
    if (pointer === event.pointerId) afterUp = setTimeout(finish, 0);
  }, capture);
  window.addEventListener("pointercancel", event => {
    if (pointer === event.pointerId) finish();
  }, capture);
  window.addEventListener("blur", finish, options);
  group.addEventListener("click", event => {
    if (afterUp !== undefined && event.detail) finish();
  }, options);

  return {
    paint({ mode }, blocked) { showPress = mode === "ptt" && !blocked; sync(); },
    dispose() { listeners.abort(); clearTimeout(afterUp); },
  };
}

/** Voice runs over the whole window: while it does, or says why it ended, its
 *  controls stay usable over a greyed page (core/shadeCover.js) and no press on
 *  them turns to the page or puts the chat's panel away. */
function markOverPage(group, state) {
  for (const mark of ["data-over-shade", "data-keeps-panel"]) group.toggleAttribute(mark, state.connection !== "off");
}

function statusLabel(state) {
  if (state.connection === "opening" || state.opening) return "starting";
  if (state.hold) return "held";
  if (state.playback === "playing") return "speaking";
  if (micMuted(state)) return "muted";
  return state.mode === "ptt" && !state.pressed ? "waiting to talk" : "listening";
}

function paintDetails(controls, state, blocked) {
  const status = statusLabel(state);
  controls.more.dataset.status = status;
  controls.more.toggleAttribute("data-ignored", Boolean(state.ignored));
  accessibleLabel(controls.more, `Voice ${status}. Open voice controls${state.ignored ? ". Review what voice heard" : ""}`);
  controls.more.disabled = blocked;
}

function paintPhoneControls(controls, details, cue, state, blocked) {
  paintDetails(controls, state, blocked);
  const active = running(state);
  const ptt = state.mode === "ptt";
  controls["press-large"].hidden = cue.hidden = !active || !ptt;
  if (cue.textContent !== talkCue(state)) cue.textContent = talkCue(state);
  details.paint(state, active && !blocked);
}

export function mountControlView(host, controller, { phone = false, menu }) {
  host.innerHTML = controlsHtml(phone);
  const controls = Object.fromEntries([...host.querySelectorAll("[data-voice-action]")]
    .map(element => [element.dataset.voiceAction, element]));
  const active = host.querySelector(".voice-active");
  const ignored = host.querySelector(".voice-ignored");
  const group = host.querySelector(".voice-controls");
  const bars = [...host.querySelectorAll(".voice-wave span")];
  const press = controls.press || controls["press-large"];
  const cue = host.querySelector(".voice-talk-cue");
  const inputChoice = mountInputChoice(group, controls);
  const pressBinding = mountPressControl(press, controller);
  const click = (name, action) => controls[name].addEventListener("click", action);
  const firstControl = () => [controls.start, controls.error, controls.stop].find(button => !button.disabled && !button.closest("[hidden]"));
  const details = phone ? mountVoiceDetails(host, controls.more, controller, firstControl) : null;
  for (const name of phone ? ["start", "error"] : ["start", "error", "settings"]) {
    click(name, () => menu.open(name, controls[name], firstControl));
  }
  click("stop", () => controller.stop({ deliberate: true }));
  click("hold", () => controller.setHold(!controller.state().hold));
  click("mute", () => controller.setMuted(!micMuted(controller.state())));
  click("answer", () => controller.answerIgnored());

  return {
    firstControl,
    paint(state, blocked = false) {
      const focused = host.contains(document.activeElement) ? document.activeElement : null;
      pressBinding.sync(state.pressed);
      active.hidden = !running(state);
      ignored.hidden = !state.ignored;
      active.dataset.connection = state.connection;
      paintButtons(controls, state, blocked);
      inputChoice?.paint(state, blocked);
      if (details) paintPhoneControls(controls, details, cue, state, blocked);
      press.disabled = blocked || state.muted || state.connection !== "live";
      press.dataset.pressed = String(state.pressed && !state.opening);
      active.dataset.opening = String(Boolean(state.opening));
      active.dataset.gated = String(micMuted(state));
      active.dataset.playing = String(state.playback === "playing" && state.outputLevel > 0);
      active.style.setProperty("--voice-input", level(state.inputLevel));
      for (const [index, bar] of bars.entries()) {
        bar.style.setProperty("--voice-level", level(state.outputLevel) * barShape[index]);
      }
      moveFocus(focused, controls, nextFocus(focused, controls, press));
      // Last: the focus moved above is voice's own, and no turn to the page either.
      markOverPage(group, state);
    },
    dispose() { details?.dispose(); inputChoice?.dispose(); pressBinding.dispose(); host.replaceChildren(); },
  };
}
