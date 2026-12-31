// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import * as mediaBlob from "../src/core/mediaBlob.js";
import { attachMediaSource, releaseMediaSource } from "../src/core/mediaBlob.js";
import { attachPreviewMedia } from "../src/core/previewMedia.js";
import { openAttachmentLightbox } from "../src/core/threadAttachmentLightbox.js";

const originalCreate = URL.createObjectURL;
const originalRevoke = URL.revokeObjectURL;

afterEach(() => {
  vi.unstubAllGlobals();
  URL.createObjectURL = originalCreate;
  URL.revokeObjectURL = originalRevoke;
  document.body.replaceChildren();
});

describe("cached media Blob URLs", () => {
  it("decodes each page into Blob bytes and releases a removed element", async () => {
    const create = vi.fn(() => "blob:clip");
    const revoke = vi.fn();
    URL.createObjectURL = create;
    URL.revokeObjectURL = revoke;
    const video = document.createElement("video");
    document.body.append(video);
    attachMediaSource(video, ["YWJj", "ZGVm"], "video/mp4");

    expect(video.getAttribute("src")).toBe("blob:clip");
    const blob = create.mock.calls[0][0];
    expect(blob.type).toBe("video/mp4");
    expect(await blob.text()).toBe("abcdef");
    video.remove();
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:clip"));
  });

  it("releases the previous URL when a media element receives new pages", () => {
    URL.createObjectURL = vi.fn().mockReturnValueOnce("blob:first").mockReturnValueOnce("blob:second");
    URL.revokeObjectURL = vi.fn();
    const image = document.createElement("img");
    document.body.append(image);
    attachMediaSource(image, ["YQ=="], "image/png");
    attachMediaSource(image, ["Yg=="], "image/png");
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:first");
    releaseMediaSource(image);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:second");
  });

  it("releases the URL even if a preview cannot bind its controls", () => {
    URL.createObjectURL = vi.fn(() => "blob:failed");
    URL.revokeObjectURL = vi.fn();
    const element = document.createElement("video");
    const bind = () => { throw new Error("cannot bind"); };
    expect(() => attachMediaSource(element, ["YQ=="], "video/webm", bind)).toThrow("cannot bind");
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:failed");
  });

  it("builds one Blob, reuses it and drops its source pages", async () => {
    const OriginalBlob = globalThis.Blob;
    const parts = [];
    globalThis.Blob = class extends OriginalBlob {
      constructor(chunks, options) {
        parts.push(chunks);
        super(chunks, options);
      }
    };
    try {
      const create = vi.spyOn(URL, "createObjectURL");
      const pages = ["YWI=", { body: "Y2Q=" }, undefined, "ZWY="];
      delete pages[2];
      const onBuilt = vi.fn();
      const body = mediaBlob.createMediaBody(pages, "video/webm", onBuilt);
      const tile = document.createElement("video");
      const lightbox = document.createElement("video");
      document.body.append(tile, lightbox);
      attachMediaSource(tile, body);
      attachMediaSource(lightbox, body);

      expect(create).toHaveBeenCalledTimes(2);
      expect(create.mock.calls[0][0]).toBe(create.mock.calls[1][0]);
      expect(await create.mock.calls[0][0].text()).toBe("abcdef");
      expect(parts).toHaveLength(1);
      expect(parts[0]).toHaveLength(4);
      expect(parts[0].every((part) => part instanceof Uint8Array)).toBe(true);
      expect(pages).toHaveLength(0);
      expect(body.pages).toBeNull();
      expect(onBuilt).toHaveBeenCalledOnce();
      create.mockRestore();
    } finally {
      globalThis.Blob = OriginalBlob;
    }
  });

  it("preserves the source pages when decoding fails", async () => {
    const pages = ["YWI=", "Y==="];
    const onBuilt = vi.fn();
    const body = mediaBlob.createMediaBody(pages, "video/webm", onBuilt);
    await expect(mediaBlob.mediaBodyBytes(body)).rejects.toMatchObject({ name: "InvalidCharacterError" });
    expect(body.blob).toBeNull();
    expect(body.pages).toEqual(["YWI=", "Y==="]);
    expect(onBuilt).not.toHaveBeenCalled();
  });

  it("yields during a large build and shares the result between consumers", async () => {
    const page = "YWJj".repeat(512 * 1024);
    const pages = Array(5).fill(page);
    const onBuilt = vi.fn();
    const body = mediaBlob.createMediaBody(pages, "video/webm", onBuilt);
    let resume;
    const firstYield = new Promise((resolve) => { resume = resolve; });
    const giveBrowserTurn = vi.fn().mockResolvedValue().mockReturnValueOnce(firstYield);
    vi.stubGlobal("scheduler", { yield: giveBrowserTurn });

    const preparing = mediaBlob.prepareLargeMediaBody(body);
    expect(mediaBlob.prepareLargeMediaBody(body)).toBe(preparing);
    expect(giveBrowserTurn).toHaveBeenCalledOnce();
    expect(body.pages).toHaveLength(5);
    expect(body.blob).toBeNull();
    resume();
    await preparing;

    expect(body.blob.size).toBe(5 * 3 * 512 * 1024);
    expect(await body.blob.slice(-3).text()).toBe("abc");
    expect(pages).toHaveLength(0);
    expect(body.pages).toBeNull();
    expect(onBuilt).toHaveBeenCalledOnce();
    expect(mediaBlob.prepareLargeMediaBody(body)).toBeUndefined();
  });

  it("does not attach a prepared preview after its source is released", async () => {
    const page = "YWJj".repeat(512 * 1024);
    const body = mediaBlob.createMediaBody(Array(5).fill(page), "image/png");
    const image = document.createElement("img");
    document.body.append(image);
    let resume;
    const firstYield = new Promise((resolve) => { resume = resolve; });
    const yieldTurn = vi.fn().mockResolvedValue().mockReturnValueOnce(firstYield);
    vi.stubGlobal("scheduler", { yield: yieldTurn });

    attachPreviewMedia(image, body, { path: "preview.png", file: { mime: "image/png" } });
    const preparing = mediaBlob.prepareLargeMediaBody(body);
    releaseMediaSource(image);
    resume();
    await preparing;

    expect(image.isConnected).toBe(true);
    expect(image.hasAttribute("src")).toBe(false);
    expect(body.pages).toBeNull();
  });

  it("stops video immediately when dismissal starts, before removing the dialog", async () => {
    const modal = openAttachmentLightbox([{
      kind: "video", name: "clip.webm", source: () => ({ mime: "video/webm", pages: ["YQ=="] }),
    }]);
    await vi.waitFor(() => expect(modal.body.querySelector("video")).toBeTruthy());
    const video = modal.body.querySelector("video");
    Object.defineProperty(video, "paused", { value: false });
    const pause = vi.spyOn(video, "pause").mockImplementation(() => {});
    const closed = modal.close();
    expect(modal.body.isConnected).toBe(true);
    expect(pause).toHaveBeenCalledOnce();
    await closed;
    expect(pause).toHaveBeenCalledOnce();
  });

  it("does not create a URL when a slow attachment finishes after close", async () => {
    const create = vi.spyOn(URL, "createObjectURL");
    let finish;
    const trigger = document.createElement("button");
    document.body.append(trigger);
    const modal = openAttachmentLightbox([{
      trigger, path: "late.webm", kind: "video", name: "late.webm",
      source: () => new Promise((resolve) => { finish = resolve; }),
    }]);
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    modal.close();
    finish({ mime: "video/webm", pages: ["YQ=="] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    modal.show(0);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(create).not.toHaveBeenCalled();
    create.mockRestore();
  });
});
