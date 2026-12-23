import { App } from "../../appState.js";
import { onDevicesChanged } from "../../devices.js";
import { authenticatedAccountId } from "../../core/accountIdentity.js";
import { deviceNameOf } from "../../core/devicePolicy.js";
import { onDeviceStateChanged } from "../../core/deviceContexts.js";
import { onHttpPreferencesChanged } from "../../core/httpConnections.js";
import { uiAddress, watchUiState } from "../../core/localUiState.js";
import { startVoiceAudio } from "../../core/voiceAgent/audio.js";
import { captureVoiceAuthority, voiceDeviceId } from "../../core/voiceAgent/proofAuthority.js";
import { createVoiceProofSession } from "../../core/voiceAgent/proofSession.js";

const STATUS = new Map(Object.entries({
  idle: "",
  requesting_mic: "Waiting for microphone access…",
  connecting_voice: "Opening voice on the selected device…",
  listening: "Microphone on",
  voice_unavailable: "Voice requires a current supported HTTPS connection on the selected device.",
  scope_ended: "The voice connection ended. Press Start to try again.",
  voice_ended: "The voice connection ended. Press Start to try again.",
  connection_lost: "The voice connection dropped. Press Start to try again.",
  provider_unavailable: "The voice model is unavailable on the selected device.",
  model_not_ready: "The voice model is still starting. Press Start when it’s ready.",
  slow_peer: "The voice connection fell behind. Press Start to try again.",
  protocol: "The selected device returned an invalid voice response.",
  mic_denied: "Microphone access was denied.",
  mic_busy: "The microphone is busy. Finish any recording and try again.",
  mic_missing: "No microphone is available.",
  mic_lost: "The microphone disconnected.",
  audio_unavailable: "Voice audio is unavailable in this browser.",
  audio_interrupted: "Voice stopped when this page lost audio access.",
  audio_stalled: "Audio fell behind. Press Start to try again.",
  busy: "The selected device is already in a voice session. Try again shortly.",
  authentication: "The selected device could not authorize voice.",
  voice_forbidden: "The selected device refused voice access.",
}));

const panel = `
  <h2>Voice agent (experimental)</h2>
  <label><input id="voice-proof-enabled" type="checkbox" disabled> Enable experimental voice</label>
  <div id="voice-proof-controls" hidden>
    <p class="settings-intro">Speech goes to the model on the selected device. On a hosted HTTPS connection, Cloudflare can read the audio. Use headphones.</p>
    <p><strong>Voice device</strong> <span id="voice-proof-device"></span></p>
    <div class="addproj">
      <button class="btn" id="voice-proof-start" disabled>Start</button>
      <button class="btn" id="voice-proof-stop" disabled>Stop</button>
      <span id="voice-proof-status" role="status"></span>
    </div>
  </div>`;

function voiceControls(root) {
  return Object.fromEntries(["enabled", "controls", "device", "start", "stop", "status"]
    .map((key) => [key, root.querySelector(`#voice-proof-${key}`)]));
}

export async function mountVoiceSettings(root, { registerDispose, isCurrent }) {
  const accountId = authenticatedAccountId();
  if (!accountId) return;
  root.innerHTML = panel;
  const controls = voiceControls(root);
  const accountEpoch = App.accountEpoch;
  const accountCurrent = () => isCurrent() && accountEpoch === App.accountEpoch && accountId === authenticatedAccountId();
  let enabled = false;
  let stopDevices;
  let stopAuthority;
  const proof = createVoiceProofSession({ allowed: () => enabled && accountCurrent(),
    captureAuthority: captureVoiceAuthority, startAudio: startVoiceAudio, state: showState,
  });

  function paint() {
    controls.enabled.checked = enabled;
    controls.controls.hidden = !enabled;
    const device = deviceNameOf(App.devices, voiceDeviceId());
    controls.device.textContent = device || "Choose a creation device under New work.";
    controls.start.disabled = !device || proof.running();
    controls.stop.disabled = !proof.running();
  }

  function showState(code) {
    controls.status.textContent = STATUS.get(code) ?? "Voice stopped. Press Start to try again.";
    if (code === "requesting_mic") {
      const recheck = () => proof.recheck();
      const stopDeviceState = onDeviceStateChanged(recheck);
      const stopPreferences = onHttpPreferencesChanged(recheck);
      const pagehide = () => proof.stop();
      window.addEventListener("pagehide", pagehide, { once: true });
      stopAuthority = () => { stopDeviceState(); stopPreferences(); window.removeEventListener("pagehide", pagehide); };
    }
    if (!proof.running()) { stopAuthority?.(); stopAuthority = null; }
    paint();
  }

  function setEnabled(next) {
    if (enabled === next) return;
    enabled = next;
    if (enabled) {
      stopDevices = onDevicesChanged(() => { proof.recheck(); paint(); });
    } else {
      proof.stop();
      stopDevices?.(); stopDevices = null;
    }
    paint();
  }

  const preference = watchUiState(uiAddress({ view: "account", entityId: accountId, kind: "voice-proof" }),
    (value) => setEnabled(value?.enabled === true), { active: accountCurrent });
  registerDispose(() => { setEnabled(false); preference.dispose(); });
  await preference.ready;
  if (!accountCurrent()) return;
  controls.enabled.disabled = false;
  controls.enabled.onchange = () => {
    const next = controls.enabled.checked;
    if (!next) setEnabled(false);
    void preference.write({ enabled: next }).catch(() => paint());
  };
  controls.start.onclick = () => { void proof.start(voiceDeviceId()); };
  controls.stop.onclick = () => proof.stop();
  paint();
}
