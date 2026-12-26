// When recordings made in this browser become text and which device does it:
// one choice for every chat and task, kept per account in this browser.
//
// A choice is `{ mode, deviceId }`. `NO_CHOICE` means none was ever saved, so
// each chat goes by its own device's settings. `undefined` means it is not
// known, because it was not read yet or cannot be: then nothing is decided, and
// no other device is asked in its place.

import { uiAddress, updateUiState } from "./localUiState.js";
import { readUiRecord, subscribeUiRecords } from "./localUiStore.js";
import { TRANSCRIPTION_MODES } from "./transcriptionSettings.js";

const VERSION = 1;
const MODES = new Set(TRANSCRIPTION_MODES.map(({ id }) => id));

export const NO_CHOICE = Object.freeze({ mode: "", deviceId: "" });

export const transcriptionChoiceAddress = (accountId) =>
  uiAddress({ view: "account", entityId: accountId, kind: "transcription" });

const isDeviceId = (id) => typeof id === "string" && id.length > 0 && id.length <= 128;

function choiceFrom({ version, mode, deviceId }) {
  if (version !== VERSION || !MODES.has(mode)) return undefined;
  const known = isDeviceId(deviceId);
  return known || mode === "off" ? { mode, deviceId: known ? deviceId : "" } : undefined;
}

export async function readTranscriptionChoice(account) {
  if (!account?.current()) return undefined;
  const record = await readUiRecord(transcriptionChoiceAddress(account.id), { strict: true });
  if (!account.current()) return undefined;
  return record?.value ? choiceFrom(record.value) : NO_CHOICE;
}

/** `listener(choice)` hears it once read and after every move. Answers stop. */
export function watchTranscriptionChoice(account, listener) {
  if (!account) {
    listener(NO_CHOICE);
    return () => {};
  }
  let generation = 0;
  const refresh = async () => {
    const wanted = ++generation;
    const choice = await readTranscriptionChoice(account).catch(() => undefined);
    if (wanted === generation) listener(choice);
  };
  const unsubscribe = subscribeUiRecords(transcriptionChoiceAddress(account.id), refresh);
  void refresh();
  return () => {
    generation += 1;
    unsubscribe();
  };
}

/** Answers false when the account is no longer the one signed in. */
export async function saveTranscriptionChoice(account, { mode, deviceId }) {
  const choice = choiceFrom({ version: VERSION, mode, deviceId });
  if (!choice) throw new Error("Choose a device to turn recordings into text.");
  if (!account?.current()) return false;
  return updateUiState(transcriptionChoiceAddress(account.id),
    (held) => ({ ...choice, version: VERSION, revision: (held?.revision || 0) + 1 }), account.current);
}
