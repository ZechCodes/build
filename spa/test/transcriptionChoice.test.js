// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/appState.js";
import { updateUiState } from "../src/core/localUiState.js";
import { captureSettingsAccount } from "../src/core/settingsAccount.js";
import {
  readTranscriptionChoice, saveTranscriptionChoice, transcriptionChoiceAddress, watchTranscriptionChoice,
} from "../src/core/transcriptionChoice.js";

const OTHER = "00000000-0000-4000-8000-000000000002";
let mine;
let accountNumber = 2;
function signIn(id) {
  const meta = document.querySelector('meta[name="build-account-id"]') ?? document.createElement("meta");
  meta.name = "build-account-id";
  meta.content = id;
  document.head.append(meta);
  App.accountEpoch += 1;
  return captureSettingsAccount();
}
beforeEach(() => { mine = `00000000-0000-4000-8000-${String(++accountNumber).padStart(12, "0")}`; });
afterEach(() => signIn(""));

describe("the transcription choice of an account in this browser", () => {
  it("is no choice until one is saved, and then the last one saved", async () => {
    const account = signIn(mine);
    expect(await readTranscriptionChoice(account)).toEqual({ mode: "", deviceId: "" });
    expect(await saveTranscriptionChoice(account, { mode: "always", deviceId: "d1" })).toBe(true);
    expect(await saveTranscriptionChoice(account, { mode: "when_needed", deviceId: "d2" })).toBe(true);
    expect(await readTranscriptionChoice(account)).toEqual({ mode: "when_needed", deviceId: "d2" });
  });

  it("can be off without a device, and nothing else can", async () => {
    const account = signIn(mine);
    await expect(saveTranscriptionChoice(account, { mode: "always", deviceId: "" })).rejects.toThrow("Choose a device");
    expect(await readTranscriptionChoice(account)).toEqual({ mode: "", deviceId: "" });
    await saveTranscriptionChoice(account, { mode: "off", deviceId: "" });
    expect(await readTranscriptionChoice(account)).toEqual({ mode: "off", deviceId: "" });
  });

  it("belongs to one account: another one neither reads it nor is written by it", async () => {
    const account = signIn(mine);
    await saveTranscriptionChoice(account, { mode: "always", deviceId: "d1" });
    const other = signIn(OTHER);
    expect(await readTranscriptionChoice(account)).toBeUndefined();
    expect(await saveTranscriptionChoice(account, { mode: "off", deviceId: "" })).toBe(false);
    expect(await readTranscriptionChoice(other)).toEqual({ mode: "", deviceId: "" });
  });

  it.each([
    ["a later version", { version: 9, revision: 1, mode: "always", deviceId: "d1" }],
    ["an unknown mode", { version: 1, revision: 1, mode: "sometimes", deviceId: "d1" }],
    ["no device", { version: 1, revision: 1, mode: "always" }],
  ])("is undecided, never another device, when the saved one has %s", async (_name, value) => {
    const account = signIn(mine);
    await updateUiState(transcriptionChoiceAddress(mine), () => value);
    expect(await readTranscriptionChoice(account)).toBeUndefined();
  });

  it("reaches a watcher when it is read and when it moves", async () => {
    const account = signIn(mine);
    const heard = vi.fn();
    const stop = watchTranscriptionChoice(account, heard);
    expect(heard).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(heard).toHaveBeenLastCalledWith({ mode: "", deviceId: "" }));
    await saveTranscriptionChoice(account, { mode: "always", deviceId: "d1" });
    await vi.waitFor(() => expect(heard).toHaveBeenLastCalledWith({ mode: "always", deviceId: "d1" }));
    stop();
    heard.mockClear();
    await saveTranscriptionChoice(account, { mode: "off", deviceId: "d1" });
    await readTranscriptionChoice(account);
    expect(heard).not.toHaveBeenCalled();
  });

  it("is no choice at once where nobody is signed in", () => {
    const heard = vi.fn();
    watchTranscriptionChoice(captureSettingsAccount(), heard);
    expect(heard).toHaveBeenCalledWith({ mode: "", deviceId: "" });
  });
});
