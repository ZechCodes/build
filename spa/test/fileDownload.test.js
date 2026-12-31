// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/core/changeEvents.js", async (original) => ({ ...await original(), bridgeCapabilities: vi.fn(() => ({ bodies: { pages: true } })) }));
import { bridgeCapabilities } from "../src/core/changeEvents.js";
import { downloadFile } from "../src/core/fileDownload.js";
import { knownDeviceContext, resetDeviceContexts } from "../src/core/deviceContexts.js";

const encoded = (bytes) => btoa(String.fromCharCode(...bytes));
const answer = (bytes, extra = {}) => ({ content_b64: encoded(bytes), size: bytes.length, mime: "application/octet-stream", truncated: false, ...extra });
const page = (bytes, offset, total, version = "a") => answer(bytes, { range: { offset, end: offset + bytes.length, total, version } });

describe("file downloads", () => {
  let click;
  let createUrl;
  beforeEach(() => {
    vi.restoreAllMocks();
    bridgeCapabilities.mockReturnValue({ bodies: { pages: true } });
    click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:download");
  });
  it("saves binary bytes under the file name and preserves the scoped RPC", async () => {
    const rpc = vi.fn().mockResolvedValue(page([0, 255, 128, 13], 0, 4));
    let link;
    click.mockImplementation(function () { link = { name: this.download, href: this.href }; });
    await downloadFile({ callRpc: rpc, scope: { project_id: "p", source_id: "s" }, path: "dir/data.bin", deviceId: "d" });
    expect(rpc).toHaveBeenCalledWith("fs.read", { project_id: "p", source_id: "s", path: "dir/data.bin", range: { offset: 0, bytes: 1048576 } }, { priority: "background" });
    expect(link).toEqual({ name: "data.bin", href: "blob:download" });
    expect(createUrl.mock.calls[0][0].size).toBe(4);
    const bytes = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve([...new Uint8Array(reader.result)]);
      reader.readAsArrayBuffer(createUrl.mock.calls[0][0]);
    });
    expect(bytes).toEqual([0, 255, 128, 13]);
    expect(document.querySelector("a[download]")).toBeNull();
  });
  it("reads a file in contiguous versioned pages", async () => {
    const rpc = vi.fn()
      .mockResolvedValueOnce(page([0, 255], 0, 4)).mockResolvedValueOnce(page([128, 13], 2, 4));
    await downloadFile({ callRpc: rpc, scope: { workspace_id: "w" }, path: "data.bin", deviceId: "d" });
    expect(rpc.mock.calls[0][1].range).toEqual({ offset: 0, bytes: 1048576 });
    expect(rpc.mock.calls[1][1].range.offset).toBe(2);
    expect(createUrl.mock.calls[0][0].size).toBe(4);
    const bytes = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve([...new Uint8Array(reader.result)]);
      reader.readAsArrayBuffer(createUrl.mock.calls[0][0]);
    });
    expect(bytes).toEqual([0, 255, 128, 13]);
  });
  it("refuses a truncated legacy result instead of saving a partial file", async () => {
    bridgeCapabilities.mockReturnValue({});
    await expect(downloadFile({ callRpc: vi.fn().mockResolvedValue(answer([1], { truncated: true })), path: "a" })).rejects.toThrow(/Update the bridge/);
    expect(click).not.toHaveBeenCalled();
  });
  it("refuses a truncated result without a valid size before handing off a download", async () => {
    const rpc = vi.fn().mockResolvedValue(answer([1], { truncated: true, size: undefined }));
    await expect(downloadFile({ callRpc: rpc, path: "data" })).rejects.toThrow(/completely/);
    expect(click).not.toHaveBeenCalled();
  });
  it.each([
    page([3, 4], 2, 4, "changed"),
    page([3, 4], 1, 4),
    page([], 2, 4),
  ])("refuses changed or incomplete pages", async (last) => {
    const rpc = vi.fn()
      .mockResolvedValueOnce(page([1, 2], 0, 4)).mockResolvedValueOnce(last);
    await expect(downloadFile({ callRpc: rpc, path: "a", deviceId: "d" })).rejects.toThrow();
    expect(click).not.toHaveBeenCalled();
  });
  it.each([[true, "abort"], [false, "close"]])("settles a chosen file by whether the reader signed out (%s) during its last write", async (signsOut, how) => {
    const size = 6 * 1048576;
    const output = {
      write: vi.fn(async () => { if (signsOut && output.write.mock.calls.length === 6) resetDeviceContexts(); }),
      close: vi.fn(async () => {}), abort: vi.fn(async () => {}),
    };
    vi.stubGlobal("showSaveFilePicker", async () => ({ createWritable: async () => output }));
    knownDeviceContext("d");
    const bytes = "A".repeat(4 * 349525) + "AA==";
    const rpc = vi.fn(async (_, { range: { offset } }) => ({
      content_b64: bytes, mime: "video/mp4", range: { offset, end: offset + 1048576, total: size, version: "a" },
    }));
    const saving = downloadFile({ callRpc: rpc, path: "a", deviceId: "d" });
    if (signsOut) await expect(saving).rejects.toThrow(/no longer available/);
    else await saving;
    expect(output.write).toHaveBeenCalledTimes(6);
    expect([output.close, output.abort].filter((settle) => settle.mock.calls.length)).toEqual([output[how]]);
    vi.unstubAllGlobals();
  });
});
