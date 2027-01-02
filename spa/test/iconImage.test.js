import { describe, expect, it, vi } from "vitest";
import { checkIconFile, encodeIconImage, readIconBitmap } from "../src/core/iconImage.js";

const bytes = hex => Uint8Array.from(Buffer.from(hex.replaceAll(" ", ""), "hex"));
const file = (header, type = "") => new File([bytes(header)], "icon", { type });
const png = "89504e470d0a1a0a 0000000d 49484452";

describe("icon file checks before decoding", () => {
  it.each([
    ["PNG", png + " 00001388 00001388", "image/png"],
    ["JPEG with APP and progressive frame", "ffd8 ffe1 0004 0000 ffc2 0008 08 0010 0020 00", "image/jpeg"],
    ["lossless WebP", "52494646 12000000 57454250 5650384c 05000000 2f 0fc00700 00", "image/webp"],
    ["simple WebP", "52494646 16000000 57454250 56503820 0a000000 100000 9d012a 10002000", "image/webp"],
    ["extended WebP", "52494646 16000000 57454250 56503858 0a000000 00000000 0f0000 1f0000", "image/webp"],
  ])("recognizes %s from its bytes even with no provided type", async (_, header, type) => {
    expect((await checkIconFile(file(header))).type).toBe(type);
  });

  it.each([
    ["SVG disguised as PNG", "3c7376673e3c2f7376673e"],
    ["GIF", "474946383961"],
    ["truncated PNG", png],
    ["empty PNG", png + " 00000000 00001388"],
    ["truncated JPEG", "ffd8 ffe1 0000"],
    ["truncated WebP", "52494646 12000000 57454250 5650384c"],
    ["movie", "52494646 16000000 41564920 56503858 0a000000 00000000 0f0000 1f0000"],
  ])("rejects %s", async (_, header) => {
    await expect(checkIconFile(file(header, "image/png"))).rejects.toThrow(/PNG, JPEG or WebP/);
  });

  it.each([
    png + " 00001388 00001389",
    "ffd8 ffc0 0008 08 1388 1389 00",
    "52494646 16000000 57454250 56503858 0a000000 00000000 ffff00 ffff00",
  ])("limits the source to 25 megapixels", async header => {
    await expect(checkIconFile(file(header))).rejects.toThrow(/25 megapixels/);
  });

  it("refuses large files before reading them", async () => {
    const arrayBuffer = vi.fn();
    await expect(checkIconFile({ size: 10 * 1024 * 1024 + 1, arrayBuffer })).rejects.toThrow(/10 MiB/);
    expect(arrayBuffer).not.toHaveBeenCalled();
  });
});

it("discards a decoded bitmap above the pixel budget even if its header passed", async () => {
  const bitmap = { width: 5001, height: 5000, close: vi.fn() };
  vi.stubGlobal("createImageBitmap", vi.fn(async () => bitmap));
  try {
    await expect(readIconBitmap(file(png + "00000001 00000001"))).rejects.toThrow(/25 megapixels/);
    expect(bitmap.close).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps the 96 KiB wire limit independent of the original file size", () => {
  const max = "A".repeat(96 * 1024 * 4 / 3);
  const canvas = bytes => ({ toDataURL: type => "data:" + type + ";base64," + bytes });
  expect(encodeIconImage(canvas(max))).toEqual({ kind: "image", png_base64: max });
  expect(() => encodeIconImage(canvas(max + "AAAA"))).toThrow(/96 KiB/);
});
