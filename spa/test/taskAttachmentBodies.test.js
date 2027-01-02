/** @vitest-environment jsdom */
// A task attachment's bytes (#116): read back in pieces, written through to
// the cache, and — past the cap — kept in page records (#95).

import { beforeEach, describe, expect, it, vi } from "vitest";
import { base64OfBytes } from "../src/core/base64.js";
import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";

vi.mock("../src/core/deviceContexts.js", async (importOriginal) => ({
  ...await importOriginal(),
  contextFor: vi.fn(),
}));

let bodies, localCache, thresholds;

const b64 = (text) => btoa(text);

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  bodies = await import("../src/core/taskAttachmentBodies.js");
  localCache = await import("../src/core/localCache.js");
  thresholds = await import("../src/core/cacheThresholds.js");
});

const address = (path) => ({ deviceId: "dev-1", entityId: "task-1", kind: thresholds.ATTACHMENT_RECORD_KIND, sub: path });

describe("reading attachment byte pages", () => {
  it("asks from where the last piece ended until it holds the whole file", async () => {
    const whole = "0123456789";
    const read = vi.fn(async (offset) => ({
      path: "/store/x.webm", mime: "video/webm", size: whole.length, offset,
      content_b64: b64(whole.slice(offset, offset + 4)),
    }));
    const answer = await bodies.readAttachmentPages(read);
    expect(read.mock.calls.map(([offset]) => offset)).toEqual([0, 4, 8]);
    expect(answer.pages).toEqual([b64("0123"), b64("4567"), b64("89")]);
    expect(answer.size).toBe(10);
    expect(answer.mime).toBe("video/webm");
  });

  it("takes a bridge older than ranges at its word: the whole file in one answer", async () => {
    const read = vi.fn(async () => ({ path: "/store/x.png", mime: "image/png", size: 3, content_b64: b64("abc") }));
    const answer = await bodies.readAttachmentPages(read);
    expect(read).toHaveBeenCalledTimes(1);
    expect(answer.pages).toEqual([b64("abc")]);
  });

  it("rejects a short download so a partial video cannot play", async () => {
    const read = vi.fn(async (offset) => ({ mime: "video/mp4", size: 100, content_b64: offset ? "" : b64("ab") }));
    await expect(bodies.readAttachmentPages(read)).rejects.toThrow("before the file was complete");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("rejects a range at the wrong offset", async () => {
    const read = vi.fn(async (offset) => ({ mime: "video/mp4", size: 4, offset: offset ? 1 : 0, content_b64: b64("ab") }));
    await expect(bodies.readAttachmentPages(read)).rejects.toThrow("wrong offset");
  });

  it("rejects malformed base64 before advancing to another range", async () => {
    const read = vi.fn(async () => ({ mime: "image/png", size: 4, content_b64: "YWJj=" }));
    await expect(bodies.readAttachmentPages(read)).rejects.toMatchObject({ name: "InvalidCharacterError" });
    expect(read).toHaveBeenCalledOnce();
  });
});

describe("a task page's attachment bodies", () => {
  it("reads the first part of a large task document from its asset stream", async () => {
    const { contextFor } = await import("../src/core/deviceContexts.js");
    const signal = new AbortController().signal;
    const bytes = new Uint8Array([97, 98, 99]);
    const open = vi.fn(async () => ({
      mime: "application/octet-stream", size: 2_097_152, length: bytes.length,
      stream: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } }),
    }));
    vi.mocked(contextFor).mockReturnValueOnce({ session: { assets: { open } } });
    const call = vi.fn(() => { throw new Error("unexpected attachment RPC"); });
    const loader = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call });
    try {
      const body = await loader.load("/store/long.txt", { firstPart: true, signal });
      expect(open).toHaveBeenCalledWith({ kind: "task_attachment", task_id: "task-1", path: "/store/long.txt" },
        { range: { start: 0, end: 1_048_576 }, signal });
      expect(body).toMatchObject({ pages: ["YWJj"], size: 2_097_152, partial: true });
      expect(call).not.toHaveBeenCalled();
      expect(await localCache.readCached(address("/store/long.txt"))).toBeUndefined();
    } finally { loader.dispose(); }
  });

  it("returns distinct byte pages and gives every range background priority", async () => {
    const whole = "0123456789";
    const call = vi.fn(async (_method, params) => {
      const offset = params.offset || 0;
      return { mime: "video/webm", size: whole.length, offset, content_b64: b64(whole.slice(offset, offset + 4)) };
    });
    const held = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call });
    expect((await held.load("/store/a.webm")).pages).toEqual([b64("0123"), b64("4567"), b64("89")]);
    expect(call.mock.calls.map(([, params]) => params.offset || 0)).toEqual([0, 4, 8]);
    expect(call.mock.calls.every(([, , envelope]) => envelope?.priority === "background")).toBe(true);
    held.dispose();
  });

  it("requests one MiB ranges and stores quarter MiB byte pages", async () => {
    const pages = await import("../src/core/bodyPages.js");
    const size = 2 * 1_048_576 + 1;
    const bytes = new Uint8Array(size).fill(65);
    const call = vi.fn(async (_method, params) => {
      const offset = params.offset || 0;
      return { mime: "video/mp4", size, offset, content_b64: base64OfBytes(bytes.subarray(offset, offset + params.length)) };
    });
    const held = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call });
    const body = await held.load("/store/large.mp4");
    expect(call.mock.calls.map(([, params]) => [params.offset || 0, params.length]))
      .toEqual([[0, 1_048_576], [1_048_576, 1_048_576], [2 * 1_048_576, 1_048_576]]);
    expect(body.pages.map((part) => atob(part).length))
      .toEqual(Array(8).fill(pages.BODY_PAGE_BYTES).concat(1));
    held.dispose();
  });

  it("sweeps device videos once per mount while loading several attachments", async () => {
    const getAllKeys = vi.spyOn(IDBObjectStore.prototype, "getAllKeys");
    const call = vi.fn(async (_method, params) => ({ path: params.path, mime: "image/png", size: 1, content_b64: b64("x") }));
    const held = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call });
    await held.load("/store/one.png");
    await held.load("/store/two.png");
    const deviceSweeps = getAllKeys.mock.calls.filter(([range]) => range?.lower === "dev-1|");
    expect(deviceSweeps).toHaveLength(1);
    held.dispose();
    getAllKeys.mockRestore();
  });

  it("does not deserialize inline attachment bodies during a device sweep", async () => {
    const older = { deviceId: "dev-1", entityId: "task-2", kind: thresholds.ATTACHMENT_RECORD_KIND, sub: "/store/inline.png" };
    await localCache.writeCached(older, { mime: "image/png", size: 1_048_576, content_b64: "x".repeat(1_000_000) });
    const get = vi.spyOn(IDBObjectStore.prototype, "get");
    const held = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call: async () => ({ mime: "image/png", size: 1, content_b64: b64("x") }) });
    await held.load("/store/current.png");
    expect(get.mock.calls.some(([key]) => String(key).includes("inline.png"))).toBe(false);
    held.dispose();
    get.mockRestore();
  });

  it("asks for no more pages once its caller has left", async () => {
    const caller = new AbortController();
    const call = vi.fn(async (_method, { offset = 0 }) => {
      caller.abort();
      return { mime: "video/webm", size: 4, offset, content_b64: b64("ab") };
    });
    const loader = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call });
    await expect(loader.load("/store/x.webm", { signal: caller.signal })).rejects.toThrow();
    expect(call).toHaveBeenCalledOnce();
    loader.dispose();
  });

  it("answers each load with a page list of its own", async () => {
    const call = vi.fn(async () => ({ mime: "image/png", size: 2, content_b64: b64("ab") }));
    const loader = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call });
    const first = await loader.load("/store/x.png");
    first.pages.length = 0;
    expect((await loader.load("/store/x.png")).pages).toEqual([b64("ab")]);
    loader.dispose();
  });

  it("releases held page arrays after the caller creates its Blob", async () => {
    const call = vi.fn(async () => ({ mime: "image/png", size: 3, content_b64: b64("png") }));
    const held = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call });
    const first = await held.load("/store/a.png");
    await held.forget("/store/a.png");
    const second = await held.load("/store/a.png");
    expect(second.pages).not.toBe(first.pages);
    expect(second.pages).toEqual(first.pages);
    expect(call).toHaveBeenCalledTimes(1);
    held.dispose();
  });

  it("writes a fetched body through to the cache and answers the next mount from it", async () => {
    const call = vi.fn(async (_method, params) => ({ path: params.path, mime: "image/png", size: 3, offset: 0, content_b64: b64("png") }));
    const first = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call });
    expect((await first.load("/store/a.png")).pages).toEqual([b64("png")]);
    expect(call).toHaveBeenCalledWith("tasks.attachment", { task_id: "task-1", path: "/store/a.png", length: 1_048_576 }, { priority: "background" });
    expect((await localCache.readCached(address("/store/a.png")))?.value.paged).toBe(true);
    first.dispose();

    const offline = vi.fn(() => new Promise(() => {}));
    const second = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call: offline });
    expect((await second.load("/store/a.png")).pages).toEqual([b64("png")]);
    expect(offline).not.toHaveBeenCalled();
    second.dispose();
  });

  it("marks a copy it answers from the cache as stored, whole or for a first part", async () => {
    const call = vi.fn(async () => ({ mime: "text/plain", size: 3, content_b64: b64("log") }));
    const held = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call });
    expect((await held.load("/store/a.txt")).stored).toBeUndefined();
    expect(await held.load("/store/a.txt")).toMatchObject({ stored: true });
    expect(await held.load("/store/a.txt", { firstPart: true })).toMatchObject({ stored: true });
    expect(call).toHaveBeenCalledTimes(1);
    held.dispose();
  });

  it("keeps a body over the cap in page records and paints it from them (#95)", async () => {
    const pages = await import("../src/core/bodyPages.js");
    const size = thresholds.ATTACHMENT_BODY_MAX_BYTES + 1;
    const whole = new Uint8Array(size).map((_, index) => index % 253);
    const call = vi.fn(async (_method, params) => {
      const offset = params.offset || 0;
      const piece = whole.subarray(offset, offset + 2 * 1_048_576);
      return { path: params.path, mime: "video/mp4", size, offset, content_b64: base64OfBytes(piece) };
    });
    const held = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call });
    const body = await held.load("/store/long.mp4");
    expect(body.mime).toBe("video/mp4");
    expect(body.pages.reduce((size, page) => size + atob(page).length, 0)).toBe(size);
    held.dispose();

    const head = await localCache.readCached(address("/store/long.mp4"));
    expect(head.value).toEqual({ mime: "video/mp4", size, paged: true, of: "whole" });
    const records = await localCache.cachedRecords({ deviceId: "dev-1", entityId: "task-1", kind: pages.PAGE_RECORD_KIND });
    expect(records.length).toBe(Math.ceil(size / pages.BODY_PAGE_BYTES));
    records.forEach((record) => expect(record.value.end - record.value.offset).toBeLessThanOrEqual(pages.BODY_PAGE_BYTES));

    const offline = vi.fn(() => new Promise(() => {}));
    const revisit = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call: offline });
    expect((await revisit.load("/store/long.mp4")).pages).toEqual(body.pages);
    expect(offline).not.toHaveBeenCalled();
    revisit.dispose();
  });

  it("splits an older bridge's whole answer into byte pages and never asks a second range", async () => {
    const pages = await import("../src/core/bodyPages.js");
    const size = pages.BODY_PAGE_BYTES + 3;
    const whole = new Uint8Array(size).fill(65);
    const call = vi.fn(async () => ({ mime: "video/mp4", size, content_b64: base64OfBytes(whole) }));
    const held = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call });
    const answer = await held.load("/store/old.mp4");
    expect(call).toHaveBeenCalledTimes(1);
    expect(answer.pages.map((part) => atob(part).length)).toEqual([pages.BODY_PAGE_BYTES, 3]);
    held.dispose();
  });

  it("re-fetches a partial body left by an older cache instead of playing it", async () => {
    await localCache.writeCached(address("/store/partial.mp4"), { mime: "video/mp4", size: 4, content_b64: b64("ab") });
    const call = vi.fn(async () => ({ mime: "video/mp4", size: 4, content_b64: b64("abcd") }));
    const held = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call });
    expect((await held.load("/store/partial.mp4")).pages).toEqual([b64("abcd")]);
    expect(call).toHaveBeenCalledTimes(1);
    held.dispose();
  });

  it("keeps the newest two large videos per task and evicts their pages with old heads", async () => {
    const pages = await import("../src/core/bodyPages.js");
    const size = thresholds.ATTACHMENT_BODY_MAX_BYTES + 1;
    const content_b64 = base64OfBytes(new Uint8Array(size).fill(88));
    const call = vi.fn(async () => ({ mime: "video/mp4", size, content_b64 }));
    const held = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call });
    for (const name of ["a", "b", "c"]) await held.load(`/store/${name}.mp4`);
    expect(await localCache.readCached(address("/store/a.mp4"))).toBeUndefined();
    expect(await localCache.readCached({ ...address("/store/a.mp4"), kind: bodies.TASK_VIDEO_META_KIND })).toBeUndefined();
    expect(await localCache.readCached(address("/store/b.mp4"))).toBeDefined();
    expect(await localCache.readCached(address("/store/c.mp4"))).toBeDefined();
    expect((await localCache.readCached({ ...address("/store/c.mp4"), kind: bodies.TASK_VIDEO_META_KIND }))?.value)
      .toMatchObject({ mime: "video/mp4", size });
    const stored = await localCache.cachedRecords({ deviceId: "dev-1", entityId: "task-1", kind: pages.PAGE_RECORD_KIND });
    expect(stored.some((record) => record.address.sub.startsWith("attachment:/store/a.mp4@"))).toBe(false);
    held.dispose();
  });

  it("expires large video pages after 72 hours when the task is opened again", async () => {
    const pages = await import("../src/core/bodyPages.js");
    const size = thresholds.ATTACHMENT_BODY_MAX_BYTES + 1;
    const content_b64 = base64OfBytes(new Uint8Array(size).fill(88));
    const call = vi.fn(async () => ({ mime: "video/mp4", size, content_b64 }));
    const first = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call });
    await first.load("/store/stale.mp4");
    first.dispose();
    const originalNow = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => originalNow() + 73 * 60 * 60 * 1000);
    const next = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call });
    await next.load("/store/current.png");
    expect(await localCache.readCached(address("/store/stale.mp4"))).toBeUndefined();
    expect(await localCache.readCached({ ...address("/store/stale.mp4"), kind: bodies.TASK_VIDEO_META_KIND })).toBeUndefined();
    const stored = await localCache.cachedRecords({ deviceId: "dev-1", entityId: "task-1", kind: pages.PAGE_RECORD_KIND });
    expect(stored.some((record) => record.address.sub.startsWith("attachment:/store/stale.mp4@"))).toBe(false);
    next.dispose();
    vi.restoreAllMocks();
  });

  it("caps large video bodies across tasks on one device and removes their pages", async () => {
    const pages = await import("../src/core/bodyPages.js");
    const size = thresholds.ATTACHMENT_BODY_MAX_BYTES + 1;
    for (let index = 0; index < 5; index += 1) {
      const head = { deviceId: "dev-1", entityId: `task-${index}`, kind: thresholds.ATTACHMENT_RECORD_KIND, sub: `/store/${index}.mp4` };
      await pages.writeBodyPage(head, { of: "whole", offset: 0, end: 1, total: size, body: b64("x") });
      await localCache.writeCached(head, { mime: "video/mp4", size, paged: true, of: "whole" });
      await localCache.writeCached({ ...head, kind: bodies.TASK_VIDEO_META_KIND }, { mime: "video/mp4", size });
    }
    const call = vi.fn(async () => ({ mime: "image/png", size: 1, content_b64: b64("x") }));
    const held = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-5", call });
    await held.load("/store/current.png");
    const heads = (await localCache.cachedAddresses({ deviceId: "dev-1" }))
      .filter((entry) => entry.kind === thresholds.ATTACHMENT_RECORD_KIND && entry.sub.endsWith(".mp4"));
    expect(heads).toHaveLength(4);
    const evicted = Array.from({ length: 5 }, (_, index) => index)
      .find((index) => !heads.some((head) => head.entityId === `task-${index}`));
    const leftovers = await localCache.cachedRecords({ deviceId: "dev-1", entityId: `task-${evicted}`, kind: pages.PAGE_RECORD_KIND });
    expect(leftovers).toEqual([]);
    held.dispose();
  });

  it("still answers a fetched body when this browser has no IndexedDB to keep it in", async () => {
    vi.resetModules();
    delete globalThis.indexedDB;
    bodies = await import("../src/core/taskAttachmentBodies.js");
    const call = vi.fn(async (_method, params) => ({ path: params.path, mime: "image/png", size: 3, offset: 0, content_b64: b64("png") }));
    const held = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call });
    const body = await held.load("/store/a.png");
    expect(body.pages).toEqual([b64("png")]);
    expect(body.mime).toBe("image/png");
    held.dispose();
  });

  it("refuses with the bridge's own error, so the tile can tell a refusal from a dead wire", async () => {
    const call = vi.fn(async () => {
      throw new Error("not an attachment on this task: /etc/passwd");
    });
    const held = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call });
    await expect(held.load("/etc/passwd")).rejects.toThrow("not an attachment on this task");
    held.dispose();
  });
});

it("refuses to assemble or cache oversized attachments even if the descriptor was stale", async () => {
  const call = vi.fn(async (_, { offset }) => ({ size: 1_073_741_824, offset, content_b64: offset ? "" : b64("ab") }));
  const held = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call });
  await expect(held.load("/store/huge.jpg")).rejects.toThrow(/too large/);
  expect(call).toHaveBeenCalledOnce();
  expect(await localCache.readCached(address("/store/huge.jpg"))).toBeUndefined();
  held.dispose();
});

it("answers the copy the cache kept when another write won", async () => {
  const path = "/store/test.png";
  const winner = { size: 6, mime: "image/png", content_b64: b64("winner") };
  const merge = localCache.mergeCachedRecordsTogether;
  vi.spyOn(localCache, "mergeCachedRecordsTogether").mockImplementationOnce(async (...args) => {
    await localCache.writeCached(address(path), winner);
    return merge(...args);
  });
  const preview = await import("../src/core/previewAsset.js");
  vi.spyOn(preview, "readPreviewAsset").mockResolvedValue({ mime: "image/png", size: 3, bytes: new TextEncoder().encode("old") });
  const loader = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call: vi.fn() });
  expect(await loader.load(path)).toEqual({ mime: "image/png", size: 6, pages: [b64("winner")] });
  expect((await localCache.readCached(address(path))).value).toMatchObject(winner);
});

it("answers a streamed file the cache could not keep", async () => {
  globalThis.indexedDB = undefined;
  const preview = await import("../src/core/previewAsset.js");
  vi.spyOn(preview, "readPreviewAsset").mockResolvedValue({ mime: "image/png", size: 3, bytes: new TextEncoder().encode("abc") });
  const loader = bodies.createTaskAttachmentBodies({ deviceId: "dev-1", taskId: "task-1", call: vi.fn() });
  expect(await loader.load("/store/test.png")).toEqual({ mime: "image/png", size: 3, pages: [b64("abc")] });
});
