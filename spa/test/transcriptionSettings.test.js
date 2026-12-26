// @vitest-environment jsdom
import hello from "../../fixtures/api/v1/session.hello.json";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const { greetBridge } = await import("../src/core/changeEvents.js");
const { contextFor } = await import("../src/core/deviceContexts.js");
const { readDeviceMethodSupport, rememberDeviceMethodSupport } = await import("../src/core/deviceMethodSupport.js");
const { machineCall, servesLiveTranscription, servesTranscription, watchTranscription } = await import("../src/core/transcriptionSettings.js");

let watched;
afterEach(() => watched?.dispose());

describe("a machine this app holds no connection to", () => {
  // A context made here would tell the next page that the machine is known
  // and offline, and a task page waits for a machine it knows.
  it("is not given one by reading its settings", async () => {
    await rememberDeviceMethodSupport("dev-1", ["transcription.start"]);
    await vi.waitFor(() => expect(servesTranscription("dev-1")).toBe(true));
    const onError = vi.fn();
    watched = watchTranscription("dev-1", () => {}, { onError });
    await watched.refresh();
    expect(onError).toHaveBeenCalled();
    expect(contextFor("dev-1")).toBeNull();
  });

  it("refuses a recording by saying so", async () => {
    await expect(machineCall("dev-1")("transcription.start", {})).rejects.toThrow("Device offline");
    expect(contextFor("dev-1")).toBeNull();
  });
});

it("uses live transcription only when the chosen device advertises the whole capability", async () => {
  const methods = [
    "transcription.live", "transcription.live_start", "transcription.live_append",
    "transcription.live_status", "transcription.live_cancel",
  ];
  expect(servesLiveTranscription("unknown")).toBe(false);
  await greetBridge(async () => hello.result, { deviceId: "live" });
  await vi.waitFor(() => expect(servesLiveTranscription("live")).toBe(true));
  expect((await readDeviceMethodSupport("live")).methods).toEqual(expect.arrayContaining(methods));
  for (const missing of methods) {
    await rememberDeviceMethodSupport("older", methods.filter((name) => name !== missing));
    await readDeviceMethodSupport("older");
    expect(servesLiveTranscription("older")).toBe(false);
  }
});
