// App settings › Transcription: when recordings made in this browser become
// text and which device does it, with that device's own setup beneath.
//
// The choice is this browser's (core/transcriptionChoice.js). A device is made
// to take recordings before a choice of it is saved, so what is shown as saved
// works; a choice that could not be saved stays on the page with the reason.
import { App } from "../../appState.js";
import { machineTakesRecordings, namedCall, transcriberName, whyNotAsked } from "../../core/chosenTranscription.js";
import { awaitingFirstAnswer, contextFor, onDeviceStateChanged } from "../../core/deviceContexts.js";
import { onDeviceMethodSupportChanged, readDeviceMethodSupport } from "../../core/deviceMethodSupport.js";
import { shownDeviceName } from "../../core/devicePolicy.js";
import { readCached } from "../../core/localCache.js";
import { captureSettingsAccount } from "../../core/settingsAccount.js";
import { esc } from "../../core/text.js";
import { NO_CHOICE, saveTranscriptionChoice, watchTranscriptionChoice } from "../../core/transcriptionChoice.js";
import { mountTranscription, transcriptionPanelHtml } from "../../core/transcriptionPanel.js";
import { servesTranscription, TRANSCRIPTION_MODES, transcriptionAddress, watchTranscription } from "../../core/transcriptionSettings.js";
import { onDevicesChanged } from "../../devices.js";

const EACH_DEVICE = { id: "", label: "As set on each device" };
const NOTES = "transcription-scope-note transcription-turns-on-note";

const page = `
  <div class="voice-settings">
    <fieldset disabled>
      <section class="panel">
        <p class="settings-intro">Turns a recording into text in the message field, for you to edit and send. The recording itself is not sent.</p>
        <div class="voice-settings-provider">
          <div class="field">
            <label for="transcription-mode">Turn recordings into text</label>
            <select id="transcription-mode" aria-describedby="${NOTES}"></select>
          </div>
          <div class="field">
            <label for="transcription-device">Device</label>
            <select id="transcription-device" aria-describedby="${NOTES}"></select>
          </div>
        </div>
        <div class="transcription-choice-status">
          <p data-choice="status" role="status" aria-live="polite"></p>
          <button type="button" class="btn" data-choice="action" hidden></button>
        </div>
        <p id="transcription-turns-on-note" class="settings-intro">If transcription is off on that device, choosing it here also turns it on there, for models that can’t take audio. Browsers still set to “As set on each device” then use it for chats on that device.</p>
        <p id="transcription-scope-note" class="settings-intro">Your choice covers every chat and task you open in this browser, whichever device they run on. Other browsers keep their own.</p>
        <p class="settings-intro">Recordings go straight from this browser to the chosen device. On hosted HTTPS, Cloudflare can read the audio.</p>
        <p class="settings-intro">If that device can’t be reached, the recording is kept so you can try again. Build never sends it to another device.</p>
      </section>
    </fieldset>
    <div data-choice="setup"></div>
  </div>`;

function showOptions(select, choices, chosen) {
  const html = choices.map(({ id, label }) => `<option value="${esc(id)}">${esc(label)}</option>`).join("");
  // Rewriting the list would close it under someone choosing from it.
  if (select.dataset.shown !== html) {
    select.innerHTML = html;
    select.dataset.shown = html;
  }
  select.value = chosen;
}

const deviceOption = ({ id }) => {
  const name = shownDeviceName(App.devices, id) || "Unnamed device";
  return { id, label: servesTranscription(id) === false ? `${name} (needs an update)` : name };
};
const isPaired = (deviceId) => App.devices.some(({ id }) => id === deviceId);

function deviceOptions(deviceId) {
  const paired = App.devices.map(deviceOption);
  if (!deviceId) return [{ id: "", label: "Choose a device" }, ...paired];
  return isPaired(deviceId) ? paired : [...paired, { id: deviceId, label: "Saved device (unavailable)" }];
}

/** The device to start from: the only one set up, or the only one there is. */
async function likelyDevice() {
  const ids = App.devices.map(({ id }) => id);
  const held = await Promise.all(ids.map((id) => readCached(transcriptionAddress(id)).catch(() => null)));
  const ready = ids.filter((_id, index) => held[index]?.value?.ready);
  const [only, ...others] = ready.length ? ready : ids;
  return only && !others.length ? only : "";
}

const TRY_AGAIN = "Try again";

/** What stands in the way of a saved choice of a device, or nothing. */
function troubleWith(deviceId, settings) {
  const name = transcriberName(deviceId);
  const away = awaitingFirstAnswer(contextFor(deviceId)) || !App.devices.length ? "" : whyNotAsked(deviceId);
  if (away) return { message: isPaired(deviceId) ? `${away} Recordings are kept until it answers.` : away };
  if (!settings) return {};
  if (!settings.ready) return { message: `Set up a transcriber on ${name} first. Recordings are kept until you do.` };
  return settings.mode === "off"
    ? { message: `Transcription is off on ${name}, so it refuses recordings.`, action: "Turn it on" } : {};
}

/** The setup of one device at a time, stood up again when it is another's. */
function setupOf(host) {
  let shown = "";
  return (deviceId) => {
    const name = shownDeviceName(App.devices, deviceId);
    const wanted = isPaired(deviceId) ? `${deviceId}\n${name}` : "";
    if (wanted === shown) return;
    shown = wanted;
    host.innerHTML = wanted ? transcriptionPanelHtml(transcriberName(deviceId)) : "";
    if (wanted) mountTranscription(host, { callRpc: namedCall(deviceId), deviceId, deviceName: () => transcriberName(deviceId) });
  };
}

/** The chosen device's settings as they are held, and word of its transcriber
 *  becoming ready. */
function followDevice(onChange, onReady) {
  let deviceId = "", held = null, ready;
  const heard = () => {
    const settings = held?.settings();
    const wasReady = ready;
    ready = settings ? settings.ready === true : wasReady;
    onChange();
    if (wasReady === false && ready) onReady();
  };
  return {
    settings: () => held?.settings() ?? null,
    follow(id) {
      if (id === deviceId) return;
      held?.dispose();
      [deviceId, ready, held] = [id, undefined, null];
      if (id) held = watchTranscription(id, () => heard(), { call: namedCall(id) });
    },
    dispose: () => held?.dispose(),
  };
}

function choiceForm(root, { active, save }) {
  const find = (selector) => root.querySelector(selector);
  const [fieldset, mode, device] = ["fieldset", "#transcription-mode", "#transcription-device"].map(find);
  const [status, action, setup] = ["status", "action", "setup"].map((name) => find(`[data-choice=${name}]`));
  const showSetup = setupOf(setup);
  let saved, likely = null, draft = null, problem = "", saving = false;

  const shown = () => {
    const choice = draft || saved || NO_CHOICE;
    return { mode: choice.mode, deviceId: choice.deviceId || likely || "" };
  };
  const chosen = followDevice(() => paint(), () => { if (draft?.mode) void commit(); });

  /** One line on how the choice stands, and what can be done about it. */
  const standing = () => {
    if (saving) return { message: "Saving…" };
    if (problem) return { message: `Not saved. ${problem}`, action: TRY_AGAIN };
    const { mode: kind, deviceId } = shown();
    return kind && kind !== "off" ? troubleWith(deviceId, chosen.settings()) : {};
  };
  const paintStanding = () => {
    const { message = "", action: offered = "" } = standing();
    if (status.textContent !== message) status.textContent = message;
    action.hidden = !offered;
    action.textContent = offered;
  };
  function paint() {
    if (!active()) return;
    fieldset.disabled = !saved || likely === null;
    const now = shown();
    showOptions(mode, saved?.mode ? TRANSCRIPTION_MODES : [EACH_DEVICE, ...TRANSCRIPTION_MODES], now.mode);
    showOptions(device, deviceOptions(now.deviceId), now.deviceId);
    chosen.follow(now.deviceId);
    showSetup(now.deviceId);
    paintStanding();
  }

  async function settle({ mode: kind, deviceId }, wanted) {
    if (kind !== "off") {
      if (!deviceId) throw new Error("Choose a device.");
      await machineTakesRecordings(deviceId);
    }
    if (draft !== wanted || !active()) return;
    if (!await save({ mode: kind, deviceId })) throw new Error("This change could not be saved.");
    if (draft === wanted) [saved, draft] = [{ mode: kind, deviceId }, null];
  }
  /** Save what is shown. A later edit takes over from one still being saved. */
  async function commit() {
    const wanted = draft = shown();
    [saving, problem] = [true, ""];
    paint();
    let failure = "";
    try {
      await settle(wanted, wanted);
    } catch (error) {
      failure = error.message || String(error);
    }
    if (draft !== null && draft !== wanted) return;
    [saving, problem] = [false, failure];
    paint();
  }
  const edit = (part) => {
    draft = { ...shown(), ...part };
    [saving, problem] = [false, ""];
    if (draft.mode) void commit();
    else paint();
  };
  mode.onchange = () => edit({ mode: mode.value });
  device.onchange = () => edit({ deviceId: device.value });
  action.onclick = () => void commit();

  return {
    paint,
    saved(choice) {
      saved = choice;
      paint();
      if (!choice) status.textContent = "The transcription setting could not be read.";
    },
    likely(deviceId) {
      likely = deviceId;
      paint();
    },
    dispose: chosen.dispose,
  };
}

export function mountTranscriptionSettings({ root, registerDispose, isCurrent }) {
  const account = captureSettingsAccount();
  if (!account) {
    root.innerHTML = `<p class="settings-intro">Sign in to change transcription settings.</p>`;
    return;
  }
  root.innerHTML = page;
  const active = () => isCurrent() && account.current();
  const view = choiceForm(root, { active, save: (choice) => saveTranscriptionChoice(account, choice) });
  const readDevices = async () => {
    for (const { id } of App.devices) void readDeviceMethodSupport(id);
    const deviceId = await likelyDevice();
    if (active()) view.likely(deviceId);
  };
  registerDispose(view.dispose);
  registerDispose(watchTranscriptionChoice(account, (choice) => { if (active()) view.saved(choice); }));
  registerDispose(onDevicesChanged(() => void readDevices()));
  registerDispose(onDeviceStateChanged(view.paint));
  registerDispose(onDeviceMethodSupportChanged(view.paint));
  void readDevices();
}
