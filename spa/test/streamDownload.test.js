/** @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";
import { streamDownload } from "../src/core/streamDownload.js";

afterEach(() => vi.unstubAllGlobals());

function withPicker(write) {
  const sink = { write, close: vi.fn(), abort: vi.fn(async () => {}) };
  vi.stubGlobal("showSaveFilePicker", vi.fn(async () => ({ createWritable: async () => sink })));
  return sink;
}

it("awaits each write before reading again and closes at exactly the declared length", async () => {
  const writes = [];
  const sink = withPicker(async (bytes) => {
    await Promise.resolve();
    writes.push(...bytes);
  });
  await streamDownload("notes.bin", 3, async (offset) => {
    expect(offset).toBe(writes.length);
    return Uint8Array.of(offset);
  });
  expect(showSaveFilePicker).toHaveBeenCalledWith({ suggestedName: "notes.bin" });
  expect(writes).toEqual([0, 1, 2]);
  expect(sink.close).toHaveBeenCalledOnce();
  expect(sink.abort).not.toHaveBeenCalled();
});

it.each([new Uint8Array(), new Uint8Array(2)])("aborts an incomplete or overlong download", async (piece) => {
  const sink = withPicker(vi.fn());
  await expect(streamDownload("notes.bin", 1, async () => piece)).rejects.toThrow(/changed/);
  expect(sink.write).not.toHaveBeenCalled();
  expect(sink.close).not.toHaveBeenCalled();
  expect(sink.abort).toHaveBeenCalledOnce();
});

it("cancels before reading on a dismissed picker", async () => {
  vi.stubGlobal("showSaveFilePicker", async () => { throw new DOMException("", "AbortError"); });
  const read = vi.fn();
  await streamDownload("clip.mp4", 100, read);
  expect(read).not.toHaveBeenCalled();
});

it("refuses without reading when the browser cannot save incrementally", async () => {
  const read = vi.fn();
  await expect(streamDownload("clip.mp4", 100, read)).rejects.toThrow(/Reload/);
  expect(read).not.toHaveBeenCalled();
});
