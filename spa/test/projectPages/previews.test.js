/** @vitest-environment jsdom */
// The opening words of a text asset, and what has no preview (#410). Pictures
// need a real canvas: test/browser/projectPages.test.js draws those.
import { beforeEach, expect, it, vi } from "vitest";

const records = vi.hoisted(() => ({ heldPreview: vi.fn(), keepPreview: vi.fn(), readAsset: vi.fn() }));
vi.mock("../../src/core/projectPages/records.js", () => records);
const { previewOf } = await import("../../src/core/projectPages/previews.js");

const place = { deviceId: "d", projectId: "p" };
const listed = (fields) => ({ version: 1, mime: "text/markdown", size: 5, ...fields });
beforeEach(() => { Object.values(records).forEach((it) => it.mockReset()); });

it("reads only the opening of a text, and says it was cut", async () => {
  records.readAsset.mockResolvedValue(new Blob(["é".repeat(4096)]));
  const preview = await previewOf(place, "a", listed({ size: 90_000 }));
  expect(records.readAsset).toHaveBeenCalledWith(place, "a", 1, 8192, undefined);
  expect(preview).toEqual({ kind: "text", text: "é".repeat(4000), truncated: true });
  expect(records.keepPreview).toHaveBeenCalledWith(place, "a", 1, preview, undefined);
});

it("answers a held preview without reading the file", async () => {
  records.heldPreview.mockResolvedValue({ kind: "text", text: "held", truncated: false });
  expect((await previewOf(place, "a", listed())).text).toBe("held");
  expect(records.readAsset).not.toHaveBeenCalled();
});

it.each([["application/zip", 10], ["video/mp4", 10], ["image/svg+xml", 10], ["text/html", 10], ["image/png", 21 * 1024 * 1024]])("has none for %s of %i bytes, and reads nothing", async (mime, size) => {
  expect(await previewOf(place, "a", listed({ mime, size }))).toEqual({ kind: "none" });
  expect(records.readAsset).not.toHaveBeenCalled();
  expect(records.keepPreview).not.toHaveBeenCalled();
});

it("reads three files at a time", async () => {
  const finish = [];
  records.readAsset.mockImplementation(() => new Promise((resolve) => finish.push(() => resolve(new Blob(["words"])))));
  const all = Promise.all(Array.from({ length: 5 }, (_, index) => previewOf(place, `a${index}`, listed())));
  await vi.waitFor(() => expect(finish).toHaveLength(3));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(finish).toHaveLength(3);
  finish.splice(0).forEach((it) => it());
  await vi.waitFor(() => expect(finish).toHaveLength(2));
  finish.forEach((it) => it());
  expect(await all).toHaveLength(5);
});
