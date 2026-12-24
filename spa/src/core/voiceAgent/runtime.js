import { App } from "../../appState.js";
import { voiceProofBrowser } from "../../config.js";
import { onDevicesChanged } from "../../devices.js";
import { onBridgeGreeted } from "../changeEvents.js";
import { captureDeviceGreeting, knownDeviceContext, onDeviceStateChanged } from "../deviceContexts.js";
import { deviceNameOf } from "../devicePolicy.js";
import { deviceTransportFor, onHttpPreferencesChanged } from "../httpConnections.js";
import { subscribeCache } from "../localCache.js";
import { mountBuildVoiceTools } from "./buildTools.js";
import { installVoiceSession, voiceController } from "./controller.js";
import { captureVoiceSettingsAccount, watchVoiceSettings } from "./settings.js";
import { mountVoiceLifecycle, voicePhoneDetector } from "./lifecycle.js";
import { captureVoiceAuthority } from "./authority.js";
import { mountSpokenUpdates } from "./spokenUpdates.js";
import { connectVoiceSession } from "./session.js";
import { readVoiceControls, rememberVoiceControls, voiceControlsAddress } from "./support.js";

let disposeRuntime;

export function resetVoiceRuntime() {
  disposeRuntime?.();
  disposeRuntime = null;
  voiceController.reset();
}

export function mountVoiceRuntime() {
  resetVoiceRuntime();
  const account = captureVoiceSettingsAccount();
  if (!account || !voiceProofBrowser()) return;
  let active = true;
  const current = () => active && account.current();
  let disposeSession;
  let provider;
  let updateChoices;
  const unsubscribe = watchVoiceSettings(account, (settings) => {
    if (!current()) return;
    const enabled = settings?.enabled === true;
    const chosen = enabled ? settings.provider : null;
    if (!enabled || !sameProvider(provider, chosen)) {
      disposeSession?.();
      disposeSession = null;
    }
    provider = chosen;
    if (settings) updateChoices = settings.announcements;
    if (enabled && !disposeSession) {
      disposeSession = mountAccountVoice(current, provider, { account, updateChoices: () => updateChoices });
    }
  });
  disposeRuntime = () => {
    active = false;
    unsubscribe();
    disposeSession?.();
  };
}

const sameProvider = (first, next) => first?.deviceId === next?.deviceId && first?.model === next?.model;

function mountAccountVoice(accountCurrent, provider, { account, updateChoices }) {
  const stopTools = mountBuildVoiceTools(account);
  let disposed = false;
  let authority;
  const current = () => !disposed && accountCurrent();
  const isPhone = voicePhoneDetector();
  const stopSession = installVoiceSession((options) => {
    const { providerDeviceId, destination, signal } = options;
    if (!current() || document.hidden || !voiceProofBrowser()) throw new Error("audio_unavailable");
    const captured = captureVoiceAuthority(providerDeviceId, destination);
    if (!captured?.current() || captured.support.controls !== 2) throw new Error("voice_unavailable");
    authority = captured;
    signal.addEventListener("abort", () => { if (authority === captured) authority = null; }, { once: true });
    return connectVoiceSession({ ...options, authority: captured,
      canSend: () => options.canSend() && microphonePageAllowed(isPhone),
      canPlay: () => options.canPlay() && !(document.hidden && isPhone()),
      stopWhenHidden: isPhone,
    });
  });
  const retireLostAuthority = () => {
    if (authority && (!current() || !authority.current())) voiceController.interrupt("scope_ended");
  };
  const stopLifecycle = mountVoiceLifecycle(voiceController);
  const stopProvider = followProvider(current, retireLostAuthority, provider);
  const stopUpdates = mountSpokenUpdates({ voice: voiceController, choices: updateChoices });
  const stopDeviceState = onDeviceStateChanged(retireLostAuthority);
  return () => {
    disposed = true;
    stopUpdates();
    stopProvider();
    stopDeviceState();
    stopLifecycle();
    voiceController.configure({ enabled: false, providerDeviceId: null, destination: null });
    stopSession();
    stopTools();
  };
}

function microphonePageAllowed(isPhone) {
  if (voiceController.state().mode === "ptt") return !document.hidden && document.hasFocus();
  return !document.hidden || !isPhone();
}

function followProvider(current, recheck, provider) {
  const device = provider?.deviceId ?? null;
  let generation = 0;

  async function paint() {
    const reading = ++generation;
    const model = device && await readVoiceControls(device);
    if (!current() || reading !== generation) return;
    const destination = model && model === provider.model ? destinationFor(device, model) : null;
    const prior = voiceController.state().destination;
    voiceController.configure({ enabled: true, providerDeviceId: device, canStart: Boolean(destination),
      destination: sameDestination(prior, destination) ? prior : destination });
  }

  function remember() {
    const context = knownDeviceContext(device);
    const greeting = captureDeviceGreeting(context);
    if (!greeting || !context.session) return;
    void rememberVoiceControls(device, context.session.voiceSupport?.(), () => current() && greeting.current());
  }

  function follow() {
    recheck();
    void paint();
  }

  const stopDevices = onDevicesChanged(follow);
  const stopHttp = onHttpPreferencesChanged(follow);
  const stopGreeting = onBridgeGreeted((id) => { if (id === device) remember(); });
  const stopCache = device && subscribeCache(voiceControlsAddress(device), follow);
  if (device) remember();
  follow();

  return () => { stopHttp(); stopDevices(); stopGreeting(); stopCache?.(); };
}

/** Who besides the device can read voice on each kind of connection. */
const reachedOver = {
  http: ({ origin, source }) => ({ hostname: new URL(origin).hostname, trust: source === "hosted" ? "hosted" : "personal" }),
  webrtc: () => ({ trust: "device" }),
};

function destinationFor(deviceId, model) {
  if (!deviceId || !model) return null;
  const label = deviceNameOf(App.devices, deviceId);
  const selection = deviceTransportFor(deviceId);
  const reached = label && reachedOver[selection.kind]?.(selection);
  return reached ? Object.freeze({ deviceId, label, model, transportKey: selection.key, ...reached }) : null;
}

const sameDestination = (first, second) => first && second
  && Object.keys(first).every((key) => first[key] === second[key]);
