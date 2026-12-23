// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const openAttachmentLightbox = vi.hoisted(() => vi.fn());
vi.mock("../src/core/threadAttachmentLightbox.js", () => ({ openAttachmentLightbox }));

import { openAttachmentPopover, openAttachmentPreview, opensPreview } from "../src/core/composerAttachmentPopover.js";

const picture = { name: "shot.png", mime: "image/png", size: 10, status: "ready", dataUrl: "data:image/png;base64,AAEC", descriptor: { path: "p" } };
let tile, hooks;
const open = (entry) => openAttachmentPopover(tile, entry, hooks).element;
const actions = (element) => [...element.querySelectorAll("[data-file-action]")].map((button) => button.textContent);

beforeEach(() => {
  document.body.innerHTML = "<button></button>";
  tile = document.querySelector("button");
  hooks = { onPreview: vi.fn(), onRemove: vi.fn(), onRetry: vi.fn(), onClose: vi.fn() };
  openAttachmentLightbox.mockClear();
});

describe("what a file's tile opens", () => {
  it("names the file as text and offers what can be done with it", () => {
    const element = open({ ...picture, name: "<i>shot</i>.png" });
    expect(element.querySelector(".composer-file-name").textContent).toBe("<i>shot</i>.png");
    expect(actions(element)).toEqual(["Preview", "Remove"]);
  });

  it("previews a picture restored from a saved draft", () => {
    openAttachmentPreview(() => tile, picture);
    const [[shown]] = openAttachmentLightbox.mock.calls[0];
    expect(shown).toMatchObject({ trigger: tile, kind: "image", name: "shot.png" });
    expect(shown.source().body.blob.size).toBe(3);
  });

  it("offers removal in the preview of a picture and not of a video", () => {
    const onRemove = vi.fn();
    openAttachmentPreview(() => tile, picture, { onRemove });
    openAttachmentPreview(() => tile, { ...picture, name: "clip.mp4", mime: "video/mp4" }, { onRemove });
    expect(openAttachmentLightbox.mock.calls.map(([, , options]) => options.onRemove)).toEqual([onRemove, undefined]);
  });

  it("closes before it previews", () => {
    open(picture).querySelector('[data-file-action="preview"]').click();
    expect(hooks.onClose).toHaveBeenCalledOnce();
    expect(hooks.onPreview).toHaveBeenCalledOnce();
  });

  it("tries a failed upload again only while its file is at hand", () => {
    const failed = { ...picture, name: "a.md", mime: "text/markdown", dataUrl: "", status: "failed" };
    expect(actions(open(failed))).toEqual(["Remove"]);
    const element = open({ ...failed, file: new File(["x"], "a.md") });
    element.querySelector('[data-file-action="retry"]').click();
    expect(hooks.onRetry).toHaveBeenCalledOnce();
    expect(hooks.onRemove).not.toHaveBeenCalled();
  });

  it("sends only a picture with bytes and no failure straight to its preview", () => {
    const file = new File(["x"], "x");
    expect(opensPreview(picture)).toBe(true);
    expect(opensPreview({ ...picture, status: "uploading", dataUrl: "", file })).toBe(true);
    expect(opensPreview({ ...picture, status: "failed" })).toBe(false);
    expect(opensPreview({ ...picture, dataUrl: "" })).toBe(false);
    expect(opensPreview({ ...picture, name: "clip.mp4", mime: "video/mp4", file })).toBe(false);
  });

  it("closes before it removes", () => {
    open(picture).querySelector('[data-file-action="remove"]').click();
    expect(hooks.onClose).toHaveBeenCalledOnce();
    expect(hooks.onRemove).toHaveBeenCalledOnce();
  });
});
