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
import { captureSettingsAccount } from "../settingsAccount.js";
import { watchVoiceSettings } from "./settings.js";
import { mountVoiceLifecycle, voicePhoneDetector } from "./lifecycle.js";
import { captureVoiceOpening } from "./authority.js";
import { mountSpokenUpdates } from "./spokenUpdates.js";
import { connectVoiceSession } from "./session.js";
import { migratedVoiceProvider, prepareVoiceStart } from "./start.js";
import { readVoiceServices, voiceServicesAddress } from "./serviceList.js";
import { sameVoiceProvider } from "./serviceIdentity.js";
import { readVoiceControls, rememberVoiceControls, voiceControlsAddress } from "./support.js";

let disposeRuntime;

function stopRevokedLogging(previous, current) {
  if (previous?.debugGrant && current && previous.debugGrant !== current.debugGrant
    && sameVoiceProvider(previous.provider, current.provider)) voiceController.revokeLogging();
}

export function resetVoiceRuntime() {
  disposeRuntime?.();
  disposeRuntime = null;
  voiceController.reset();
}

export function mountVoiceRuntime() {
  resetVoiceRuntime();
  const account = captureSettingsAccount();
  if (!account || !voiceProofBrowser()) return;
  let active = true;
  const current = () => active && account.current();
  let mounted;
  let latest;
  let updateChoices;
  const unsubscribe = watchVoiceSettings(account, (settings) => {
    if (!current()) return;
    const enabled = settings?.enabled === true;
    const previous = latest;
    latest = settings;
    stopRevokedLogging(previous, settings);
    if (!enabled || !mounted?.keep(settings)) {
      mounted?.dispose();
      mounted = null;
    }
    if (settings) updateChoices = settings.announcements;
    if (enabled && !mounted) {
      mounted = mountAccountVoice(current, settings.provider, { account, updateChoices: () => updateChoices, settings: () => latest });
    }
  });
  disposeRuntime = () => {
    active = false;
    unsubscribe();
    mounted?.dispose();
  };
}

function mountAccountVoice(accountCurrent, provider, { account, updateChoices, settings }) {
  const selected = (settings) => sameVoiceProvider(settings.provider, provider);
  const stopTools = mountBuildVoiceTools(account, selected);
  let disposed = false;
  let authority;
  const current = () => !disposed && accountCurrent();
  const isPhone = voicePhoneDetector();
  const stopSession = installVoiceSession((options) => {
    const { providerDeviceId, destination, signal } = options;
    if (!current() || document.hidden || !voiceProofBrowser()) throw new Error("audio_unavailable");
    const captured = captureVoiceOpening(providerDeviceId, destination);
    if (!captured.current()) throw new Error("scope_ended");
    authority = captured;
    signal.addEventListener("abort", () => { if (authority === captured) authority = null; }, { once: true });
    return connectVoiceSession({ ...options,
      authority: prepareVoiceStart({ account, opening: captured, initial: settings(), destination, signal, applySettings }),
      policyRevision: () => {
        const latest = settings();
        return latest?.enabled && !latest.policyPending && selected(latest) ? latest.revision : null;
      },
      canSend: () => options.canSend() && microphonePageAllowed(isPhone),
      canPlay: () => options.canPlay() && !(document.hidden && isPhone()),
      stopWhenHidden: isPhone,
    });
  });
  const retireLostAuthority = () => {
    if (authority && (!current() || !authority.current())) voiceController.interrupt("scope_ended");
  };
  const stopLifecycle = mountVoiceLifecycle(voiceController);
  let stopProvider = followProvider(account, current, retireLostAuthority, provider);
  const stopUpdates = mountSpokenUpdates({ voice: voiceController, choices: updateChoices });
  const stopDeviceState = onDeviceStateChanged(retireLostAuthority);
  function applySettings(latest) {
    if (selected(latest)) return true;
    if (!migratedVoiceProvider(provider, latest)) return false;
    provider = latest.provider;
    stopProvider();
    stopProvider = followProvider(account, current, retireLostAuthority, provider);
    return true;
  }
  return {
    keep: applySettings,
    dispose() {
      disposed = true;
      stopUpdates();
      stopProvider();
      stopDeviceState();
      stopLifecycle();
      voiceController.configure({ enabled: false, providerDeviceId: null, destination: null });
      stopSession();
      stopTools();
    },
  };
}

function microphonePageAllowed(isPhone) {
  if (voiceController.state().mode === "ptt") return !document.hidden && document.hasFocus();
  return !document.hidden || !isPhone();
}

function followProvider(account, current, recheck, provider) {
  const device = provider?.deviceId ?? null;
  let generation = 0;

  async function paint() {
    const reading = ++generation;
    const chosen = device && await usableProvider(account, provider);
    if (!current() || reading !== generation) return;
    const destination = chosen && destinationFor(chosen);
    const prior = voiceController.state().destination;
    voiceController.configure({ enabled: true, providerDeviceId: device, canStart: Boolean(destination),
      destination: sameDestination(prior, destination) ? prior : destination });
  }

  function remember() {
    const context = knownDeviceContext(device);
    const greeting = captureDeviceGreeting(context);
    if (!greeting || !context.session) return;
    void rememberVoiceControls(device, context.session.voiceOffered?.(), () => current() && greeting.current());
  }

  function follow() {
    recheck();
    void paint();
  }

  const stopDevices = onDevicesChanged(follow);
  const stopHttp = onHttpPreferencesChanged(follow);
  const stopGreeting = onBridgeGreeted((id) => { if (id === device) remember(); });
  const cacheAddress = provider?.serviceId ? voiceServicesAddress(account.id, device) : voiceControlsAddress(device);
  const stopCache = device && subscribeCache(cacheAddress, follow);
  if (device) remember();
  follow();

  return () => { generation += 1; stopHttp(); stopDevices(); stopGreeting(); stopCache?.(); };
}

async function usableProvider(account, provider) {
  if (!provider.serviceId) return await readVoiceControls(provider.deviceId) === provider.model ? provider : null;
  const inventory = await readVoiceServices(account, provider.deviceId);
  return inventory?.registry && inventory.selectable ? providerFromInventory(provider, inventory) : null;
}

function providerFromInventory(provider, inventory) {
  const row = inventory.services?.find(({ id, binding }) => id === provider.serviceId && binding === provider.binding);
  if (row?.state === "incompatible") return null;
  if (row) return { ...provider, model: row.name };
  return !inventory.services || inventory.registration_error ? provider : null;
}

/** Who besides the device can read voice on each kind of connection. */
const reachedOver = {
  http: ({ origin, source }) => ({ hostname: new URL(origin).hostname, trust: source === "hosted" ? "hosted" : "personal" }),
  webrtc: () => ({ trust: "device" }),
};

function destinationFor({ deviceId, model, serviceId, binding }) {
  if (!deviceId || !model) return null;
  const label = deviceNameOf(App.devices, deviceId);
  const selection = deviceTransportFor(deviceId);
  const reached = label && reachedOver[selection.kind]?.(selection);
  return reached ? Object.freeze({ deviceId, label, model, ...(serviceId && { serviceId, binding }), transportKey: selection.key, ...reached }) : null;
}

const sameDestination = (first, second) => first && second
  && Object.keys(first).every((key) => key === "model" && first.binding ? true : first[key] === second[key])
  && first.binding === second.binding;
