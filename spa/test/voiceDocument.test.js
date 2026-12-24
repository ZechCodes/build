import { afterEach, describe, expect, it, vi } from "vitest";
import { voiceProofBrowser } from "../src/config.js";

const electron = "Mozilla/5.0 Chrome/145.0 Electron/44.1.1";
const voiceApi = Object.fromEntries(
  ["voiceOpen", "voiceSend", "voiceConsume", "voiceClose", "onVoiceEvent"].map((name) => [name, () => {}]),
);

function page({ userAgent = "Chrome/145.0", ...over } = {}) {
  const windowRef = {
    isSecureContext: true, AudioContext: class {}, AudioWorkletNode: class {}, AbortSignal, Promise,
    navigator: { userAgent, mediaDevices: { getUserMedia() {} } }, ...over,
  };
  windowRef.top = over.top ?? windowRef;
  vi.stubGlobal("window", windowRef);
}

afterEach(() => vi.unstubAllGlobals());

describe("which pages offer voice", () => {
  it.each([
    ["a browser tab", {}, true],
    ["the desktop app", { userAgent: electron, buildBridgeHttp: voiceApi }, true],
    ["a desktop app from before voice", { userAgent: electron, buildBridgeHttp: { open() {} } }, false],
    ["a desktop app with part of the voice API", { userAgent: electron, buildBridgeHttp: { ...voiceApi, voiceSend: undefined } }, false],
    ["a desktop app without direct HTTPS", { userAgent: electron }, false],
    ["a frame inside another page", { top: {} }, false],
    ["a frame inside the desktop app", { userAgent: electron, buildBridgeHttp: voiceApi, top: {} }, false],
    ["an insecure page", { isSecureContext: false }, false],
  ])("%s", (_name, over, offered) => {
    page(over);
    expect(voiceProofBrowser()).toBe(offered);
  });
});
