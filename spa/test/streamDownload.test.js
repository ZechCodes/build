/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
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

describe("a save whose owner ends", () => {
  const ending = () => { const owner = new AbortController(); return { owner, end: () => owner.abort(new Error("Let go")) }; };

  it("discards the output when the owner ends during the last write", async () => {
    const { owner, end } = ending();
    const sink = withPicker(async () => end());
    await expect(streamDownload("a", 1, async () => Uint8Array.of(1), { signal: owner.signal })).rejects.toThrow("Let go");
    expect(sink.close).not.toHaveBeenCalled();
    expect(sink.abort).toHaveBeenCalledOnce();
  });

  it("discards the output when it is no longer wanted after the last write", async () => {
    let wanted = true;
    const sink = withPicker(async () => { wanted = false; });
    await expect(streamDownload("a", 1, async () => Uint8Array.of(1), { current: () => wanted })).rejects.toThrow(/no longer available/);
    expect(sink.close).not.toHaveBeenCalled();
    expect(sink.abort).toHaveBeenCalledOnce();
  });

  it("stops waiting for a read that never answers", async () => {
    const { owner, end } = ending();
    const sink = withPicker(vi.fn());
    const read = vi.fn(() => new Promise(() => {}));
    const saving = expect(streamDownload("a", 1, read, { signal: owner.signal })).rejects.toThrow("Let go");
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    end();
    await saving;
    expect(sink.abort).toHaveBeenCalledOnce();
  });

  it("ends a browser download that is waiting to be read", async () => {
    const { owner, end } = ending();
    const port = { postMessage: vi.fn(), close: vi.fn() };
    vi.stubGlobal("MessageChannel", class { port1 = port; port2 = {}; });
    const controller = { scriptURL: new URL("/app/sw.js", location.origin).href, postMessage: vi.fn() };
    vi.stubGlobal("navigator", { serviceWorker: { controller } });
    const saving = expect(streamDownload("a", 1, vi.fn(), { signal: owner.signal })).rejects.toThrow("Let go");
    end();
    await saving;
    expect(port.postMessage).toHaveBeenLastCalledWith(null);
    expect(port.close).toHaveBeenCalledOnce();
  });
});

it("refuses without reading when the browser cannot save incrementally", async () => {
  const read = vi.fn();
  await expect(streamDownload("clip.mp4", 100, read)).rejects.toThrow(/Reload/);
  expect(read).not.toHaveBeenCalled();
});

const clip = { name: "clip.bin", path: "clip.bin", size: 6 * 1024 ** 2 };
const active = () => true;
const changing = async (path, { downloadOffset: offset }) => ({
  path, offset, size: clip.size, mime: "text/plain", content_b64: btoa("abc"), version: offset ? "b" : "a",
});

it.each([true, false])("rejects a missing or changed version at the picker (missing first %s)", async missing => {
  const { downloadAttachment } = await import("../src/core/attachmentDownload.js");
  const sink = withPicker(vi.fn());
  const load = missing ? async (...args) => ({ ...await changing(...args), version: undefined }) : changing;
  await expect(downloadAttachment({ load, active }, clip)).rejects.toThrow(/changed/);
  expect(sink.write).toHaveBeenCalledTimes(missing ? 0 : 1);
  expect(sink.close).not.toHaveBeenCalled();
  expect(sink.abort).toHaveBeenCalledOnce();
});

it("ends the worker stream before sending a changed page", async () => {
  const { downloadAttachment } = await import("../src/core/attachmentDownload.js");
  const sent = [];
  const port = { postMessage: data => sent.push(data), close: vi.fn() };
  vi.stubGlobal("MessageChannel", class { port1 = port; port2 = {}; });
  const worker = {
    scriptURL: new URL("/app/sw.js", location.origin).href,
    postMessage: async () => {
      await port.onmessage({ data: "pull" });
      await port.onmessage({ data: "pull" });
    },
  };
  vi.stubGlobal("navigator", { serviceWorker: { controller: worker } });
  await expect(downloadAttachment({ load: changing, active }, clip)).rejects.toThrow(/changed/);
  expect(sent).toEqual([Uint8Array.of(97, 98, 99), null]);
  expect(port.close).toHaveBeenCalledOnce();
});

it("streams 6 MiB from a legacy bridge one bounded unversioned page at a time", async () => {
  const { downloadAttachment } = await import("../src/core/attachmentDownload.js");
  const { fetchThreadAttachment } = await import("../src/core/threadAttachmentPages.js");
  const sink = withPicker(vi.fn());
  const content_b64 = btoa("a".repeat(1024 ** 2));
  const rpc = vi.fn(async (_, { path, offset }) => ({ path, offset, size: clip.size, mime: "video/mp4", content_b64 }));
  const load = (path, how) => fetchThreadAttachment(rpc, "entity", path, true, {}, how);
  await downloadAttachment({ load, active }, clip);
  expect(rpc.mock.calls[0][1].streaming).toBeUndefined();
  expect(sink.write).toHaveBeenCalledTimes(6);
  expect(sink.close).toHaveBeenCalledOnce();
});
