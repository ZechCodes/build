// Which device turns a recording made in this browser into text, and whether
// it becomes text at all.
//
// The choice in App settings decides (core/transcriptionChoice.js), whichever
// device the chat is on. A chosen device that is away, too old or not ready
// fails the recording and is named: it is kept, and no other device is asked.
// Until anything is chosen, each chat goes by its own device's settings.

import { App } from "../appState.js";
import { deviceAwayText } from "./deviceAway.js";
import { canAnswer, contextFor } from "./deviceContexts.js";
import { shownDeviceName } from "./devicePolicy.js";
import { readCached, writeCached } from "./localCache.js";
import { captureSettingsAccount } from "./settingsAccount.js";
import { watchTranscriptionChoice } from "./transcriptionChoice.js";
import { machineCall, modeApplies, servesLiveTranscription, servesTranscription, transcriptionAddress, watchTranscription } from "./transcriptionSettings.js";

const GONE = "The device chosen for transcription is no longer paired. Choose another in App settings.";
const OFF = "Transcription is off in this browser.";
const UNREAD = "The transcription setting could not be read. Try again.";

export const transcriberName = (deviceId) => shownDeviceName(App.devices, deviceId) || "The chosen device";
export const updateToTranscribe = (name) => `Update Build on ${name} to use transcription.`;

const isGone = (deviceId) => App.devices.length > 0 && !App.devices.some(({ id }) => id === deviceId);
const awayText = (deviceId) => {
  const context = contextFor(deviceId);
  const name = transcriberName(deviceId);
  return context?.blocked || context?.unsupported ? deviceAwayText(context, name) : `${name} isn’t connected.`;
};

/** Why a device cannot be asked to transcribe right now, or "". */
export function whyNotAsked(deviceId) {
  if (isGone(deviceId)) return GONE;
  if (!canAnswer(contextFor(deviceId))) return awayText(deviceId);
  return servesTranscription(deviceId) === false ? updateToTranscribe(transcriberName(deviceId)) : "";
}

/** A device's calls, refused by its name when it cannot be asked. */
export const namedCall = (deviceId) => async (...asked) => {
  const problem = whyNotAsked(deviceId);
  if (problem) throw new Error(problem);
  return machineCall(deviceId)(...asked);
};

/** The chosen device's calls. It may not be the one the chat is on, so what
 *  goes wrong there names it too. */
const chosenCall = (deviceId) => async (...asked) => {
  const answer = await namedCall(deviceId)(...asked);
  return answer?.state === "failed" && answer.message
    ? { ...answer, message: `${transcriberName(deviceId)}: ${answer.message}` } : answer;
};

const never = { becomesText: () => false, refresh: async () => {}, dispose() {} };
const refusing = (reason) => async () => { throw new Error(reason); };

/** What each kind of choice does with a recording. */
const FOLLOWS = {
  unread: () => ({ ...never, decided: false, call: refusing(UNREAD) }),
  none: (_choice, deviceId, onChange) =>
    ({ ...watchTranscription(deviceId, onChange), deviceId, decided: true, call: machineCall(deviceId) }),
  off: () => ({ ...never, decided: true, call: refusing(OFF) }),
  device: ({ mode, deviceId }, _chat, onChange) => ({
    ...watchTranscription(deviceId, onChange, { call: namedCall(deviceId) }),
    deviceId, decided: true, becomesText: (hears) => modeApplies(mode, hears), call: chosenCall(deviceId),
  }),
};
const kindOf = (choice) => {
  if (!choice) return "unread";
  if (!choice.mode) return "none";
  return choice.mode === "off" ? "off" : "device";
};

/** Watch what becomes of recordings made for a chat on `deviceId`. `onChange()`
 *  hears everything that could move what `becomesText` answers. */
export function watchChosenTranscription(deviceId, onChange) {
  let followed = FOLLOWS.unread();
  let ready = false;
  const moved = () => { if (ready) onChange(); };
  const stop = watchTranscriptionChoice(captureSettingsAccount(), (choice) => {
    followed.dispose();
    followed = FOLLOWS[kindOf(choice)](choice, deviceId, moved);
    moved();
  });
  // What is known at once is there to be asked, not announced.
  ready = true;
  return {
    /** Whether it is known yet what becomes of a recording. */
    decided: () => followed.decided,
    becomesText: (hears) => followed.becomesText(hears),
    live() {
      const settings = followed.settings?.();
      return settings?.transcriber === "built_in" && settings.ready && settings.mode !== "off"
        && servesLiveTranscription(followed.deviceId);
    },
    refresh: () => followed.refresh(),
    /** The calls of the device that takes one made now: whoever holds them
     *  finishes there, though the choice moves on. */
    get call() { return followed.call; },
    dispose() {
      stop();
      followed.dispose();
    },
  };
}

/** What a device's settings are: as it says now, or as it last said when it is
 *  away and that was on. */
async function settingsNow(deviceId) {
  const problem = whyNotAsked(deviceId);
  if (!problem) return machineCall(deviceId)("transcription.settings", {});
  const held = (await readCached(transcriptionAddress(deviceId)))?.value;
  if (canAnswer(contextFor(deviceId)) || isGone(deviceId) || !held?.ready || held.mode === "off") throw new Error(problem);
  return held;
}

/**
 * Whether a device takes the recordings it is about to be chosen for: its own
 * switch refuses them while it is off. Browsers with nothing chosen go by that
 * switch, so it is moved only when it is off and `mayTurnOn` says so, and only
 * as far as models that cannot take audio. Throws why it could not be.
 */
export async function machineTakesRecordings(deviceId, { mayTurnOn = false } = {}) {
  const settings = await settingsNow(deviceId);
  if (!settings.ready) throw new Error(`Set up a transcriber on ${transcriberName(deviceId)} first.`);
  if (settings.mode !== "off") return true;
  if (!mayTurnOn) return false;
  await writeCached(transcriptionAddress(deviceId),
    await machineCall(deviceId)("transcription.configure", { mode: "when_needed" }));
  return true;
}
