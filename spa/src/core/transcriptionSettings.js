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

/** true or false as the machine last said, undefined when it never has. */
export const servesTranscription = (deviceId) => deviceMethodSupport(deviceId, "transcription.start");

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

export const recordingBecomesText = (settings, hears) =>
  settings?.ready === true && APPLIES[settings.mode]?.(hears) === true;

/** This machine's calls, on whichever connection it has when each is made. One
 *  the app holds no context for is refused, not given a context: an empty one
 *  tells other pages that the machine is known and offline. */
export const machineCall = (deviceId) => async (...asked) => {
  const context = contextFor(deviceId);
  if (!context) throw new Error("Device offline");
  return context.rpc(...asked);
};

/** Watch one machine's settings. `onChange()` hears everything that could move
 *  what `becomesText` answers, and `onError(error)` a read that failed: the
 *  settings held before it go on standing. */
export function watchTranscription(deviceId, onChange, {
  call = machineCall(deviceId), onError = () => {},
} = {}) {
  let settings = null;
  const record = watchSettingsRecord(transcriptionAddress(deviceId), (held) => {
    settings = held || null;
    onChange();
  });
  const refresh = async () => {
    if (servesTranscription(deviceId) !== true) return;
    await record.pull(() => call("transcription.settings", {})).catch(onError);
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
  if (servesTranscription(deviceId) === undefined) void readDeviceMethodSupport(deviceId);
  else void refresh();

  return {
    becomesText: (hears) => servesTranscription(deviceId) === true && recordingBecomesText(settings, hears),
    settings: () => settings,
    /** Hold what the machine answered to a change. */
    write: record.write,
    refresh,
    dispose() {
      for (const stop of stops) stop();
      record.dispose();
    },
  };
}
