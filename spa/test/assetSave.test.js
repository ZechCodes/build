/** @vitest-environment jsdom */
// Saving a file from one authorized GET. The stream is injected: the shared
// client owns the request, and these saves own what reaches the disk.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/core/notify.js", () => ({ notifyError: vi.fn() }));
vi.mock("../src/core/changeEvents.js", () => ({ bridgeCapabilities: vi.fn(() => ({ bodies: { pages: true } })) }));
vi.mock("../src/core/deviceContexts.js", () => ({ contextFor: vi.fn(() => null) }));

import { contextFor } from "../src/core/deviceContexts.js";
import { httpFailure } from "../src/core/httpEndpoint.js";
import { downloadAttachment, wireDownloadChip, wirePreviewDownload } from "../src/core/attachmentDownload.js";
import { saveAsset } from "../src/core/assetSave.js";
import { downloadFile } from "../src/core/fileDownload.js";
import { notifyError } from "../src/core/notify.js";

const MIB = 1_048_576;
const LARGE = 6 * MIB;
let saved, blobs;

const bytesOf = (blob) => new Promise((resolve) => {
  const reader = new FileReader();
  reader.onload = () => resolve(new Uint8Array(reader.result));
  reader.readAsArrayBuffer(blob);
});

/** An opener answering `chunks`, that records its requests and its cancels. */
function assetOf(chunks, { size, mime = "application/octet-stream", failure } = {}) {
  const asset = { signals: [], pulls: 0 };
  asset.open = vi.fn(async ({ signal }) => {
    asset.signals.push(signal);
    const left = [...chunks];
    const stream = new ReadableStream({
      pull(controller) {
        asset.pulls += 1;
        if (left.length) controller.enqueue(left.shift());
        else if (failure) controller.error(failure);
        else controller.close();
      },
    }, { highWaterMark: 0 });
    return { size: size ?? chunks.reduce((sum, chunk) => sum + chunk.length, 0), mime, stream };
  });
  return asset;
}

const largeChunks = () => Array.from({ length: 6 }, (_, index) => new Uint8Array(MIB).fill(index + 1));

function withPicker(write = vi.fn()) {
  const sink = { write, close: vi.fn(), abort: vi.fn(async () => {}) };
  vi.stubGlobal("showSaveFilePicker", vi.fn(async () => ({ createWritable: async () => sink })));
  return sink;
}

function withWorker(messages) {
  const port = { postMessage: vi.fn(), close: vi.fn() };
  vi.stubGlobal("MessageChannel", class { port1 = port; port2 = {}; });
  const worker = {
    scriptURL: new URL("/app/sw.js", location.origin).href,
    postMessage: vi.fn(async () => { for (const data of messages) await port.onmessage({ data }); }),
  };
  vi.stubGlobal("navigator", { serviceWorker: { controller: worker } });
  return { port, worker };
}

beforeEach(() => {
  saved = [];
  blobs = new Map();
  notifyError.mockClear();
  let count = 0;
  URL.createObjectURL = (blob) => {
    const url = `blob:test/${++count}`;
    blobs.set(url, blob);
    return url;
  };
  URL.revokeObjectURL = () => {};
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function () {
    saved.push({ name: this.download, blob: blobs.get(this.href) });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a small save", () => {
  it.each([
    ["empty", []],
    ["small", [Uint8Array.of(0, 255), Uint8Array.of(128, 13, 10)]],
  ])("writes the exact bytes of an %s file from one request", async (_, chunks) => {
    const asset = assetOf(chunks);
    await saveAsset({ open: asset.open, name: "data.bin" });
    expect(asset.open).toHaveBeenCalledOnce();
    expect(saved.map(({ name }) => name)).toEqual(["data.bin"]);
    expect([...await bytesOf(saved[0].blob)]).toEqual(chunks.flatMap((chunk) => [...chunk]));
  });

  it("only ever hands active content to a named download", async () => {
    const asset = assetOf([new TextEncoder().encode("<script>1</script>")]);
    await saveAsset({ open: asset.open, name: "page.html" });
    expect(saved[0].name).toBe("page.html");
    expect(saved[0].blob.type).toBe("application/octet-stream");
  });

  it.each([
    ["is cut short", [Uint8Array.of(1)], { size: 2 }, /incomplete|completely/],
    ["runs past its length", [Uint8Array.of(1, 2)], { size: 1 }, /completely/],
    ["runs on after its length", [Uint8Array.of(1), Uint8Array.of(2)], { size: 1 }, /completely/],
    ["has bytes when it said it was empty", [Uint8Array.of(1)], { size: 0 }, /completely/],
    ["loses access", [Uint8Array.of(1)], { size: 2, failure: new Error("Access ended") }, /Access ended/],
    ["changes after its last byte", [Uint8Array.of(1)], { size: 1, failure: new Error("The file changed") }, /changed/],
  ])("saves nothing when the body %s", async (_, chunks, options, message) => {
    const asset = assetOf(chunks, options);
    await expect(saveAsset({ open: asset.open, name: "a" })).rejects.toThrow(message);
    expect(saved).toEqual([]);
    expect(asset.open).toHaveBeenCalledOnce();
    expect(asset.signals[0].aborted).toBe(true);
  });

  it("refuses a file whose length is not the one on record", async () => {
    const asset = assetOf([Uint8Array.of(1, 2)]);
    await expect(saveAsset({ open: asset.open, name: "a", size: 3 })).rejects.toThrow(/changed/);
    expect(saved).toEqual([]);
    expect(asset.signals[0].aborted).toBe(true);
  });

  it("stops when the conversation is let go", async () => {
    const asset = assetOf([Uint8Array.of(1), Uint8Array.of(2)]);
    const current = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false);
    await expect(saveAsset({ open: asset.open, name: "a", current })).rejects.toThrow(/no longer available/);
    expect(saved).toEqual([]);
    expect(asset.signals[0].aborted).toBe(true);
  });
});

describe("a save whose owner ends", () => {
  const GONE = "The file is no longer available.";

  it("gives up its turn when it is still queued", async () => {
    const owner = new AbortController();
    const open = vi.fn(({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
    const saving = expect(saveAsset({ open, name: "a", signal: owner.signal })).rejects.toThrow(GONE);
    owner.abort();
    expect(open.mock.calls[0][0].signal.aborted).toBe(true);
    await saving;
  });

  it("asks for nothing when the owner is already gone", async () => {
    const asset = assetOf([Uint8Array.of(1)]);
    await expect(saveAsset({ open: asset.open, name: "a", signal: AbortSignal.abort() })).rejects.toThrow(GONE);
    expect(asset.open).not.toHaveBeenCalled();
  });
});

describe("a large save", () => {
  it("picks the file first, then writes one request to it a chunk at a time", async () => {
    const chunks = largeChunks();
    const asset = assetOf(chunks);
    const order = [];
    const sink = withPicker(vi.fn(async (bytes) => {
      await Promise.resolve();
      order.push(bytes[0]);
      expect(asset.pulls).toBeLessThanOrEqual(order.length + 1);
    }));
    showSaveFilePicker.mockImplementation(async () => {
      expect(asset.open).not.toHaveBeenCalled();
      return { createWritable: async () => sink };
    });
    await saveAsset({ open: asset.open, name: "clip.mp4", size: LARGE });
    expect(order).toEqual([1, 2, 3, 4, 5, 6]);
    expect(asset.open).toHaveBeenCalledOnce();
    expect(sink.close).toHaveBeenCalledOnce();
    expect(saved).toEqual([]);
  });

  it("asks for nothing when the picker is dismissed", async () => {
    vi.stubGlobal("showSaveFilePicker", async () => { throw new DOMException("", "AbortError"); });
    const asset = assetOf(largeChunks());
    await saveAsset({ open: asset.open, name: "clip.mp4", size: LARGE });
    expect(asset.open).not.toHaveBeenCalled();
  });

  it.each([
    ["is cut short", { size: LARGE }, largeChunks().slice(0, 5)],
    ["loses access", { size: LARGE, failure: new Error("Access ended") }, largeChunks().slice(0, 5)],
    ["changes after its last byte", { size: LARGE, failure: new Error("The file changed") }, largeChunks()],
    ["is another length", { size: LARGE + 1 }, largeChunks()],
  ])("discards the output when the file %s", async (_, options, chunks) => {
    const asset = assetOf(chunks, options);
    const sink = withPicker();
    await expect(saveAsset({ open: asset.open, name: "clip.mp4", size: LARGE })).rejects.toThrow();
    expect(sink.close).not.toHaveBeenCalled();
    expect(sink.abort).toHaveBeenCalledOnce();
    expect(asset.open).toHaveBeenCalledOnce();
    expect(asset.signals[0].aborted).toBe(true);
  });

  it.each(["owner", "session"])("discards the output when its %s ends during the last write", async (ends) => {
    const ending = { owner: new AbortController(), session: new AbortController() };
    const asset = assetOf(largeChunks());
    let writes = 0;
    const sink = withPicker(vi.fn(async () => { if (++writes === 6) ending[ends].abort(new Error("Ended")); }));
    const open = async (how) => ({ ...await asset.open(how), signal: ending.session.signal });
    await expect(saveAsset({ open, name: "clip.mp4", size: LARGE, signal: ending.owner.signal })).rejects.toThrow();
    expect(sink.write).toHaveBeenCalledTimes(6);
    expect(sink.close).not.toHaveBeenCalled();
    expect(sink.abort).toHaveBeenCalledOnce();
  });

  it("goes to the browser's downloads when its size is only known from the answer", async () => {
    withPicker();
    const { port, worker } = withWorker(["pull", "pull", "pull", "pull", "pull", "pull", "done"]);
    const asset = assetOf(largeChunks());
    await saveAsset({ open: asset.open, name: "clip.mp4" });
    expect(showSaveFilePicker).not.toHaveBeenCalled();
    expect(worker.postMessage.mock.calls[0][0]).toEqual({ type: "build.download", name: "clip.mp4", size: LARGE });
    expect(port.postMessage.mock.calls.map(([bytes]) => bytes[0])).toEqual([1, 2, 3, 4, 5, 6]);
    expect(asset.open).toHaveBeenCalledOnce();
  });

  it("ends the request when the browser's download is cancelled", async () => {
    withWorker(["pull", "cancel"]);
    const asset = assetOf(largeChunks());
    await saveAsset({ open: asset.open, name: "clip.mp4" });
    expect(asset.signals[0].aborted).toBe(true);
    expect(asset.pulls).toBeLessThan(6);
  });

  it("hands the worker only a chunk's own bytes", async () => {
    const { port } = withWorker(["pull", "pull", "done"]);
    const shared = new Uint8Array(LARGE);
    const asset = assetOf([shared.subarray(0, MIB), shared.subarray(MIB)]);
    await saveAsset({ open: asset.open, name: "clip.mp4" });
    for (const [bytes, [buffer]] of port.postMessage.mock.calls) {
      expect(buffer).toBe(bytes.buffer);
      expect(buffer.byteLength).toBe(bytes.byteLength);
    }
  });
});

describe("Files", () => {
  const scope = { workspace_id: "w", source_id: "s" };
  const connected = (open) => contextFor.mockImplementation((id) => id === "d" ? { session: { assets: open && { open } } } : null);
  afterEach(() => contextFor.mockImplementation(() => null));

  it("streams a file by its scope, with no paged read", async () => {
    const asset = assetOf([Uint8Array.of(1, 2)]);
    const open = vi.fn((_, how) => asset.open(how));
    connected(open);
    const callRpc = vi.fn();
    await downloadFile({ callRpc, scope, path: "dir/data.bin", deviceId: "d" });
    expect(open).toHaveBeenCalledOnce();
    expect(open.mock.calls[0]).toEqual([{ kind: "file", ...scope, path: "dir/data.bin" }, { signal: expect.any(AbortSignal) }]);
    expect(saved[0].name).toBe("data.bin");
    expect(callRpc).not.toHaveBeenCalled();
  });

  it("does not retry a refused stream as pages", async () => {
    const callRpc = vi.fn();
    connected(async () => { throw new Error("No such file"); });
    await expect(downloadFile({ callRpc, scope, path: "a", deviceId: "d" })).rejects.toThrow("No such file");
    expect(callRpc).not.toHaveBeenCalled();
  });

  it("reads pages where the connection has no streams", async () => {
    connected(null);
    const callRpc = vi.fn(async () => ({ content_b64: btoa("a"), range: { offset: 0, end: 1, total: 1, version: "v" } }));
    await downloadFile({ callRpc, scope, path: "a", deviceId: "d" });
    expect(callRpc).toHaveBeenCalledOnce();
    expect(saved).toHaveLength(1);
  });
});

it.each([
  ["asset_changed", "The file changed. Try downloading it again."],
  ["asset_incomplete", "The file could not be read completely. Try downloading it again."],
  ["network", "The connection was lost. Try downloading it again."],
])("says plainly what %s means, and saves nothing", async (code, message) => {
  const { open } = assetOf([Uint8Array.of(1)], { size: 2, failure: httpFailure(code) });
  await expect(saveAsset({ open, name: "a" })).rejects.toThrow(message);
  expect(saved).toEqual([]);
});

describe("attachments", () => {
  const PATH = "/store/memo.bin";
  const chipOf = (size) => {
    const chip = document.createElement("button");
    Object.assign(chip.dataset, { attachmentPath: PATH, attachmentName: "memo.bin", attachmentSize: String(size) });
    return chip;
  };
  const options = (asset, extra = {}) => ({
    read: vi.fn(async () => ({ body: { blob: new Blob(["paged"]) } })),
    load: vi.fn(), active: () => true, held: () => undefined,
    openerFor: vi.fn(() => asset?.open ?? null), ...extra,
  });
  const press = async (chip, how) => {
    wireDownloadChip(chip, how);
    await chip.onclick();
  };

  it("saves a small file through the reader that keeps a stored copy", async () => {
    const asset = assetOf([Uint8Array.of(9)]);
    const how = options(asset, { read: vi.fn(async () => ({ body: { blob: new Blob([Uint8Array.of(1, 2, 3)]) } })) });
    await press(chipOf(3), how);
    expect(how.read).toHaveBeenCalledExactlyOnceWith(PATH);
    expect(asset.open).not.toHaveBeenCalled();
    expect([...await bytesOf(saved[0].blob)]).toEqual([1, 2, 3]);
  });

  it("saves a large file from one request", async () => {
    const sink = withPicker();
    const asset = assetOf(largeChunks());
    const how = options(asset);
    await press(chipOf(LARGE), how);
    expect(how.openerFor).toHaveBeenCalledWith(PATH);
    expect(asset.open).toHaveBeenCalledOnce();
    expect(how.read).not.toHaveBeenCalled();
    expect(sink.close).toHaveBeenCalledOnce();
  });

  it("asks for nothing when the bytes are held", async () => {
    const asset = assetOf([Uint8Array.of(1)]);
    const how = options(asset, { held: () => ({ body: { blob: new Blob(["held"]) } }) });
    await press(chipOf(4), how);
    expect(asset.open).not.toHaveBeenCalled();
    expect(how.read).not.toHaveBeenCalled();
    expect(saved).toHaveLength(1);
  });

  it.each([
    ["the start of the file", { partial: true, body: { blob: new Blob(["x"]) } }],
    ["a preview address without bytes", { body: { url: "/app/.media/1" } }],
  ])("does not save %s as the file", async (_what, held) => {
    const asset = assetOf([Uint8Array.of(1, 2, 3)]);
    await press(chipOf(3), options(asset, { held: () => held, read: async () => held }));
    expect(asset.open).toHaveBeenCalledOnce();
    expect([...await bytesOf(saved[0].blob)]).toEqual([1, 2, 3]);
  });

  it("saves nothing held once the owner has let go", async () => {
    const how = options(null, { held: () => ({ body: { blob: new Blob(["held"]) } }), active: () => false });
    await press(chipOf(4), how);
    expect(saved).toEqual([]);
  });

  describe("from the preview", () => {
    const previewOf = (asset, size) => {
      const button = document.createElement("button");
      const how = options(asset);
      const file = { path: PATH, name: "memo.bin", size };
      const preview = wirePreviewDownload(button, vi.fn());
      preview.showing({ ...file, download: () => downloadAttachment(how, file) });
      return { button, preview, how };
    };

    it("saves a small, partly previewed file from one request", async () => {
      const asset = assetOf([Uint8Array.of(1, 2), Uint8Array.of(3)]);
      const { button, preview, how } = previewOf(asset, 3);
      const readWhole = vi.fn();
      preview.landedPart(readWhole);
      button.click();
      await vi.waitFor(() => expect(saved).toHaveLength(1));
      expect(asset.open).toHaveBeenCalledOnce();
      expect(readWhole).not.toHaveBeenCalled();
      expect(how.load).not.toHaveBeenCalled();
      expect([...await bytesOf(saved[0].blob)]).toEqual([1, 2, 3]);
    });

    it("saves a whole previewed file without a request", async () => {
      const asset = assetOf([Uint8Array.of(9)]);
      const { button, preview } = previewOf(asset, 3);
      preview.landed({ blob: new Blob([Uint8Array.of(1, 2, 3)]) });
      button.click();
      expect(saved).toHaveLength(1);
      expect(asset.open).not.toHaveBeenCalled();
      expect([...await bytesOf(saved[0].blob)]).toEqual([1, 2, 3]);
    });

    it("streams a file whose preview holds only an address", async () => {
      const asset = assetOf([Uint8Array.of(1, 2, 3)]);
      const { button, preview } = previewOf(asset, 3);
      preview.landed({ url: "/app/.media/1" });
      button.click();
      await vi.waitFor(() => expect(saved).toHaveLength(1));
      expect(asset.open).toHaveBeenCalledOnce();
      expect([...await bytesOf(saved[0].blob)]).toEqual([1, 2, 3]);
    });
  });

  it("reads pages where the connection has no streams", async () => {
    const how = options(null);
    await press(chipOf(5), how);
    expect(how.read).toHaveBeenCalledOnce();
    expect(saved).toHaveLength(1);
  });

  it("streams a large file to the picked output", async () => {
    const sink = withPicker();
    const asset = assetOf(largeChunks());
    const how = options(asset);
    await downloadAttachment(how, { path: PATH, name: "memo.bin", size: LARGE });
    expect(sink.write).toHaveBeenCalledTimes(6);
    expect(sink.close).toHaveBeenCalledOnce();
    expect(how.load).not.toHaveBeenCalled();
  });

  it("reports a refused stream and does not retry it as pages", async () => {
    withPicker();
    const how = options({ open: async () => { throw new Error("No such file"); } });
    await press(chipOf(LARGE), how);
    expect(notifyError).toHaveBeenCalledWith("Could not download memo.bin", "No such file");
    expect(how.read).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
  });
});

describe("the native desktop sink", () => {
  it("chooses a sink without a preliminary read for a known large file", async () => {
    const open = vi.fn();
    open.save = vi.fn(async () => false);
    await saveAsset({ open, name: "clip.webm", size: LARGE });
    expect(open).not.toHaveBeenCalled();
    expect(open.save).toHaveBeenCalledExactlyOnceWith({ name: "clip.webm", size: LARGE, signal: expect.any(AbortSignal) });
    expect(saved).toEqual([]);
  });

  it("closes a probe and pins the version when a large file had no recorded size", async () => {
    const cancel = vi.fn();
    const open = vi.fn(async () => ({ size: LARGE, etag: '"original"', stream: { cancel } }));
    open.save = vi.fn(async () => {
      expect(cancel).toHaveBeenCalledOnce();
      throw httpFailure("asset_changed");
    });
    await expect(saveAsset({ open, name: "clip.webm" })).rejects.toThrow(/changed/);
    expect(open.save).toHaveBeenCalledExactlyOnceWith({
      name: "clip.webm", size: LARGE, etag: '"original"', signal: expect.any(AbortSignal),
    });
    expect(saved).toEqual([]);
  });

  it("keeps a small file on the download-manager path", async () => {
    const { open } = assetOf([Uint8Array.of(1, 2)]);
    open.save = vi.fn();
    await saveAsset({ open, name: "image.png" });
    expect(open.save).not.toHaveBeenCalled();
    expect(saved[0].name).toBe("image.png");
  });
});
