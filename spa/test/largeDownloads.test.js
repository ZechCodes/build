/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { attachmentListHtml } from "../src/core/attachmentTiles.js";
import { createTaskAttachmentTiles } from "../src/core/taskAttachmentTiles.js";
import { createThreadState, wireThreadAttachments } from "../src/core/thread.js";
import { fetchThreadAttachment } from "../src/core/threadAttachmentPages.js";
import { cachedAddresses } from "../src/core/localCache.js";
import { streamDownload } from "../src/core/streamDownload.js";
import { downloadFile } from "../src/core/fileDownload.js";

vi.mock("../src/core/streamDownload.js", () => ({ streamDownload: vi.fn() }));
vi.mock("../src/core/changeEvents.js", async (original) => ({
  ...await original(), bridgeCapabilities: () => ({ bodies: { pages: true }, fs: { largeUploads: true } }),
}));

const size = 1024 * 1_048_576;
const path = "/store/clip.mp4";
const name = "clip.mp4";

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  vi.clearAllMocks();
});

describe("one GiB attachments", () => {
  it.each(["thread", "tasks"])("does not load media to paint %s and serves only requested download ranges", async (surface) => {
    document.body.innerHTML = attachmentListHtml([
      { name, path, size, mime: "video/mp4" }, { name: "big.jpg", path: "/store/big.jpg", size, mime: "image/jpeg" },
    ]);
    const call = vi.fn(async (_, { offset = 0 }) => ({ path, size, offset, version: "v1", mime: "video/mp4", content_b64: offset > 6 ? "" : btoa("abc") }));
    const state = createThreadState();
    const tiles = createTaskAttachmentTiles({ deviceId: "dev", taskId: "task", call, root: () => document.body });
    if (surface === "tasks") tiles.wire();
    else wireThreadAttachments(document.body, (path, how) => fetchThreadAttachment(call, "thread", path, true, {}, how), state);
    expect(document.querySelector("video,img")).toBeNull();
    expect(call).not.toHaveBeenCalled();
    document.querySelector("button.thread-attachment").click();
    expect(streamDownload).toHaveBeenCalledWith(name, size, expect.any(Function), expect.objectContaining({ current: expect.any(Function) }));
    const read = streamDownload.mock.calls[0][2];
    expect([...await read(0)]).toEqual([97, 98, 99]);
    expect([...await read(3)]).toEqual([97, 98, 99]);
    expect(call).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenLastCalledWith(`${surface}.attachment`, expect.objectContaining({
      path, offset: 3, length: 1_048_576, streaming: true,
    }), expect.objectContaining({ priority: "background" }));
    for (const version of ["v2", undefined]) {
      call.mockResolvedValueOnce({ path, size, offset: 6, version, mime: "video/mp4", content_b64: btoa("abc") });
      await expect(read(6)).rejects.toThrow(/changed/);
    }
    call.mockResolvedValueOnce({ path, size: size - 1, offset: 6, content_b64: btoa("abc") });
    await expect(read(6)).rejects.toThrow(/changed/);
    expect(state.attachment(path)).toBeUndefined();
    expect(await cachedAddresses({ deviceId: "dev" })).toEqual([]);
    tiles.dispose();
    state.dispose();
  });

  it("streams a Files download and rejects a changed version midstream", async () => {
    const callRpc = vi.fn(async (_, { range }) => range
      ? { content_b64: btoa("abc"), range: { offset: range.offset, end: range.offset + 3, total: size, version: range.offset ? "b" : "a" } }
      : { size, truncated: true });
    await downloadFile({ callRpc, path: name, deviceId: "dev" });
    expect(callRpc.mock.calls[0][1].range).toEqual({ offset: 0, bytes: 1048576 });
    expect(streamDownload).toHaveBeenCalledWith(name, size, expect.any(Function), expect.objectContaining({ current: expect.any(Function) }));
    const read = streamDownload.mock.calls[0][2];
    expect([...await read(0)]).toEqual([97, 98, 99]);
    expect(callRpc).toHaveBeenCalledTimes(1);
    await expect(read(3)).rejects.toThrow(/changed/);
  });
});

it("does not prefetch images above the single-record cap", () => {
  document.body.innerHTML = attachmentListHtml([{ name: "big.jpg", path, size: 5 * 1_048_576 + 1, mime: "image/jpeg" }]);
  const read = vi.fn(() => new Promise(() => {}));
  const state = createThreadState();
  wireThreadAttachments(document.body, read, state);
  expect(read).not.toHaveBeenCalled();
  state.dispose();
});

it("streams a binary bigger than a cached body even below the legacy agent limit", async () => {
  const bytes = 5 * 1_048_576 + 1;
  document.body.innerHTML = attachmentListHtml([{ name: "archive.zip", path, size: bytes, mime: "application/zip" }]);
  const read = vi.fn(() => new Promise(() => {}));
  const state = createThreadState();
  wireThreadAttachments(document.body, read, state);
  document.querySelector("button.thread-attachment").click();
  expect(streamDownload).toHaveBeenCalledWith("archive.zip", bytes, expect.any(Function), expect.objectContaining({ current: expect.any(Function) }));
  expect(read).not.toHaveBeenCalled();
  state.dispose();
});

it("previews just the first range of a large document and streams Download independently", async () => {
  const name = "output.log";
  document.body.innerHTML = attachmentListHtml([{ name, path, size, mime: "text/plain" }]);
  const call = vi.fn(async (_, { offset }) => ({
    path, size, offset, version: "v1", mime: "text/plain", content_b64: btoa("start"),
  }));
  const state = createThreadState();
  wireThreadAttachments(document.body, (path, how) => fetchThreadAttachment(call, "thread", path, true, {}, how), state);
  document.querySelector("button.thread-attachment").click();
  await vi.waitFor(() => expect(document.querySelector(".attachment-document-notice")).toBeTruthy());
  expect(call).toHaveBeenCalledOnce();
  document.querySelector(".thread-lightbox-download").click();
  expect(streamDownload).toHaveBeenCalledWith(name, size, expect.any(Function), expect.objectContaining({ current: expect.any(Function) }));
  expect(state.attachment(path)).toBeUndefined();
  document.querySelector(".thread-lightbox-close").click();
  state.dispose();
});
