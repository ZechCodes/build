// @vitest-environment jsdom
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const { contextFor } = await import("../src/core/deviceContexts.js");
const { rememberDeviceMethodSupport } = await import("../src/core/deviceMethodSupport.js");
const { machineCall, servesTranscription, watchTranscription } = await import("../src/core/transcriptionSettings.js");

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
