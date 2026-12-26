// One machine's transcription settings, and when a recording made for it
// becomes text instead of being sent as sound.
//
// Both facts come from the cache: what the machine's bridge serves, written at
// every greeting, and the settings, read again each time a composer or the
// Settings panel opens and at every greeting while it stands. A change made in
// another open app is therefore seen here the next time either happens.

import { onBridgeGreeted } from "./changeEvents.js";
import { contextFor } from "./deviceContexts.js";
import { deviceMethodSupport, onDeviceMethodSupportChanged, readDeviceMethodSupport } from "./deviceMethodSupport.js";
import { watchSettingsRecord } from "./settingsRecords.js";

export const transcriptionAddress = (deviceId = "") => ({ deviceId, entityId: "", kind: "transcription" });
export const transcriptionEngineAddress = (deviceId = "") => ({ deviceId, entityId: "", kind: "transcription-engine" });

/** true or false as the machine last said, undefined when it never has. */
export const servesTranscription = (deviceId) => deviceMethodSupport(deviceId, "transcription.start");

// A missing operation makes the whole recording use the existing job path.
const LIVE_TRANSCRIPTION = [
  "transcription.live", "transcription.live_start", "transcription.live_append",
  "transcription.live_status", "transcription.live_cancel",
];
export const servesLiveTranscription = (deviceId) =>
  LIVE_TRANSCRIPTION.every((name) => deviceMethodSupport(deviceId, name) === true);

export const TRANSCRIPTION_MODES = [
  { id: "off", label: "Off" },
  { id: "when_needed", label: "When the model can’t take audio" },
  { id: "always", label: "Always" },
];

/** `hears` is whether the recipient takes recordings: true, false, or null
 *  while the machine has not said. Nothing is decided on a null. */
const APPLIES = {
  always: () => true,
  when_needed: (hears) => hears === false,
};

export const modeApplies = (mode, hears) => APPLIES[mode]?.(hears) === true;

export const recordingBecomesText = (settings, hears) => settings?.ready === true && modeApplies(settings.mode, hears);

/** This machine's calls, on whichever connection it has when each is made. One
 *  the app holds no context for is refused, not given a context: an empty one
 *  tells other pages that the machine is known and offline. */
export const machineCall = (deviceId) => async (...asked) => {
  const context = contextFor(deviceId);
  if (!context) throw new Error("Device offline");
  return context.rpc(...asked);
};

/** Watch one cached answer, read again whenever the machine greets or changes
 *  what it serves: `ask(call)` when it serves `method`. `onChange()` hears either move, and
 *  `onError(error)` a read that failed: what was held goes on standing. */
export function watchMachineAnswer(deviceId, { address, method, ask }, onChange, {
  call = machineCall(deviceId), onError = () => {},
} = {}) {
  const served = () => deviceMethodSupport(deviceId, method);
  let value = null;
  const record = watchSettingsRecord(address, (held) => {
    value = held || null;
    onChange();
  });
  const refresh = async () => {
    if (served() !== true) return;
    await record.pull(() => ask(call)).catch(onError);
  };
  const stops = [
    onBridgeGreeted((id) => { if (id === deviceId) void refresh(); }),
    onDeviceMethodSupportChanged((id) => {
      if (id !== deviceId) return;
      onChange();
      void refresh();
    }),
  ];
  // The first read announces itself when it moves what is held; when the app
  // already held it, nothing would.
  if (served() === undefined) void readDeviceMethodSupport(deviceId);
  else void refresh();

  return {
    served,
    value: () => value,
    /** Hold what the machine answered to a change. */
    write: record.write,
    refresh,
    dispose() {
      for (const stop of stops) stop();
      record.dispose();
    },
  };
}

/** Watch one machine's settings. `onChange()` hears everything that could move
 *  what `becomesText` answers. */
export function watchTranscription(deviceId, onChange, options) {
  const { value: settings, served, ...held } = watchMachineAnswer(deviceId, {
    address: transcriptionAddress(deviceId), method: "transcription.start",
    ask: (asked) => asked("transcription.settings", {}),
  }, onChange, options);
  return {
    ...held,
    settings,
    becomesText: (hears) => served() === true && recordingBecomesText(settings(), hears),
  };
}
