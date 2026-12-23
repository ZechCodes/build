import { App } from "../../appState.js";
import { voiceProofBrowser } from "../../config.js";
import { onDevicesChanged } from "../../devices.js";
import { authenticatedAccountId } from "../accountIdentity.js";
import { onBridgeGreeted } from "../changeEvents.js";
import { captureDeviceGreeting, knownDeviceContext, onDeviceStateChanged } from "../deviceContexts.js";
import { creationDeviceId, deviceNameOf } from "../devicePolicy.js";
import { deviceTransportFor, onHttpPreferencesChanged } from "../httpConnections.js";
import { subscribeCache } from "../localCache.js";
import { installVoiceSession, voiceController } from "./controller.js";
import { watchLegacyVoiceFlag } from "./legacyPreference.js";
import { mountVoiceLifecycle, voicePhoneDetector } from "./lifecycle.js";
import { captureVoiceAuthority } from "./authority.js";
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
  const accountId = authenticatedAccountId();
  if (!accountId || !voiceProofBrowser()) return;
  const epoch = App.accountEpoch;
  let active = true;
  const current = () => active && epoch === App.accountEpoch && authenticatedAccountId() === accountId;
  let disposeSession;
  const unsubscribe = watchLegacyVoiceFlag(accountId, (enabled) => {
    if (enabled) disposeSession ||= mountAccountVoice(current);
    else {
      disposeSession?.();
      disposeSession = null;
    }
  }, current);
  disposeRuntime = () => {
    active = false;
    unsubscribe();
    disposeSession?.();
  };
}

function mountAccountVoice(accountCurrent) {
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
  const stopProvider = followProvider(current, retireLostAuthority);
  const stopDeviceState = onDeviceStateChanged(retireLostAuthority);
  return () => {
    disposed = true;
    stopProvider();
    stopDeviceState();
    stopLifecycle();
    voiceController.configure({ enabled: false, providerDeviceId: null, destination: null });
    stopSession();
  };
}

function microphonePageAllowed(isPhone) {
  if (voiceController.state().mode === "ptt") return !document.hidden && document.hasFocus();
  return !document.hidden || !isPhone();
}

function followProvider(current, recheck) {
  let provider;
  let stopCache;
  let generation = 0;

  async function paint() {
    const reading = ++generation;
    const device = provider;
    const model = device && await readVoiceControls(device);
    if (!current() || reading !== generation) return;
    const destination = destinationFor(device, model);
    const prior = voiceController.state().destination;
    voiceController.configure({ enabled: true, providerDeviceId: device, canStart: Boolean(destination),
      destination: sameDestination(prior, destination) ? prior : destination });
  }

  function remember(device) {
    const context = knownDeviceContext(device);
    const greeting = captureDeviceGreeting(context);
    if (!greeting) return;
    const session = context.session;
    void rememberVoiceControls(device, session?.voiceSupport?.(), () => current() && greeting.current());
  }

  function follow() {
    recheck();
    const device = App.selectedDeviceId || creationDeviceId(App.devices);
    // The legacy default can move with device presence after the user stops.
    // A live session keeps its own exact authenticated Opening.
    if (provider !== device && !isEngaged()) {
      stopCache?.();
      provider = device;
      stopCache = device && subscribeCache(voiceControlsAddress(device), () => void paint());
      if (device) remember(device);
    }
    void paint();
  }

  const stopDevices = onDevicesChanged(follow);
  const stopHttp = onHttpPreferencesChanged(follow);
  const stopGreeting = onBridgeGreeted((device) => { if (device === provider) remember(device); });
  const stopController = voiceController.subscribe((state) => {
    if (state.connection === "off") {
      const next = App.selectedDeviceId || creationDeviceId(App.devices);
      if (next !== provider) follow();
    }
  });
  follow();

  return () => { stopController(); stopHttp(); stopDevices(); stopGreeting(); stopCache?.(); };
}

const isEngaged = () => ["opening", "live"].includes(voiceController.state().connection);

function destinationFor(deviceId, model) {
  if (!deviceId || !model) return null;
  const label = deviceNameOf(App.devices, deviceId);
  const selection = deviceTransportFor(deviceId);
  if (!label || selection.kind !== "http") return null;
  return Object.freeze({ deviceId, label, model, transportKey: selection.key,
    hostname: new URL(selection.origin).hostname, trust: selection.source === "hosted" ? "hosted" : "personal" });
}

const sameDestination = (first, second) => first && second
  && Object.keys(first).every((key) => first[key] === second[key]);
