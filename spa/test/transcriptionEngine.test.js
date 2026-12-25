// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import fixture from "../../fixtures/api/v1/transcription.engine_status.json";
import saved from "../../fixtures/api/v1/transcription.settings.json";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const { mountTranscription, transcriptionPanelHtml } = await import("../src/core/transcriptionPanel.js");
const { rememberDeviceMethodSupport } = await import("../src/core/deviceMethodSupport.js");
const { wipeCache } = await import("../src/core/localCache.js");

const ENGINE = ["transcription.engine_status", "transcription.start"];
const ABSENT = { ...fixture.result, error: null };
const at = (state, more = {}) => ({ ...ABSENT, state, ...more });
let host, status, settings, answers, call;

const find = (selector) => host.querySelector(selector);
const part = (name) => find(`[data-engine=${name}]`);
const line = (name) => part(name).textContent;
const offered = () => ["install", "cancel", "remove"].filter((name) => !part(name).hidden);
const asked = (method) => call.mock.calls.filter(([name]) => name === method).map(([, params]) => params);
const panelLine = (name) => find(`[data-transcription=${name}]`).textContent;
const chooseBuiltIn = () => {
  const select = find("#transcription-transcriber");
  select.value = "built_in";
  for (const event of ["input", "change"]) select.dispatchEvent(new Event(event, { bubbles: true }));
};

async function mount(first, serves = ENGINE) {
  status = first;
  await rememberDeviceMethodSupport("d1", serves);
  document.body.innerHTML = `<div id="host">${transcriptionPanelHtml()}</div>`;
  host = document.querySelector("#host");
  mountTranscription(host, { callRpc: call, deviceId: "d1", deviceName: () => "Laptop", pollMs: 5 });
  await vi.waitFor(() => expect(panelLine("unavailable")).toBe(""));
  chooseBuiltIn();
}

beforeEach(async () => {
  document.body.innerHTML = "";
  await wipeCache();
  settings = { ...saved.result, mode: "off" };
  answers = {
    "transcription.settings": () => settings,
    "transcription.configure": (params) => ({ ...settings, ...params }),
    "transcription.engine_status": () => status,
    "transcription.engine_install": () => (status = at("downloading", { downloaded_bytes: 91_600_000 })),
    "transcription.engine_cancel": () => (status = ABSENT),
    "transcription.engine_remove": () => (status = ABSENT),
  };
  call = vi.fn(async (method, params) => answers[method](params));
});

describe("the built-in transcriber", () => {
  it("says what it costs, its language and its licences before anything is downloaded", async () => {
    await mount(ABSENT);
    await vi.waitFor(() => expect(offered()).toEqual(["install"]));
    expect(find("[data-transcriber=built_in]").hidden).toBe(false);
    expect(find("[data-transcriber=built_in]").textContent).toContain("English only");
    expect(line("cost")).toBe("The download is 183 MB. It takes 174 MB of disk space, and about 400 MB of memory while it transcribes.");
    expect(line("install")).toBe("Download (183 MB)");
    expect(part("notices").querySelector("a").href).toBe("https://github.com/k2-fsa/sherpa-onnx");
    expect(asked("transcription.engine_install")).toEqual([]);
  });

  it("downloads the release it showed, follows it and reads the settings again", async () => {
    await mount(ABSENT);
    await vi.waitFor(() => expect(offered()).toEqual(["install"]));
    part("install").click();
    await vi.waitFor(() => expect(line("message")).toBe("Downloading…"));
    expect(asked("transcription.engine_install")).toEqual([{ release: ABSENT.offer.release }]);
    expect(line("received")).toBe("92 of 183 MB");
    expect(offered()).toEqual(["cancel"]);
    status = at("checking");
    await vi.waitFor(() => expect(line("message")).toBe("Checking that it works on Laptop…"));
    const reads = asked("transcription.settings").length;
    status = at("installed");
    await vi.waitFor(() => expect(line("message")).toBe("Installed on Laptop. Save to use it."));
    expect(offered()).toEqual(["remove"]);
    await vi.waitFor(() => expect(asked("transcription.settings").length).toBeGreaterThan(reads));
  });

  it("cancels a download", async () => {
    await mount(at("downloading"));
    await vi.waitFor(() => expect(offered()).toEqual(["cancel"]));
    part("cancel").click();
    await vi.waitFor(() => expect(offered()).toEqual(["install"]));
    expect(asked("transcription.engine_cancel")).toEqual([{}]);
  });

  it("removes what is installed", async () => {
    await mount(at("installed"));
    await vi.waitFor(() => expect(offered()).toEqual(["remove"]));
    part("remove").click();
    await vi.waitFor(() => expect(offered()).toEqual(["install"]));
    expect(line("message")).toBe("");
  });

  it("says why an install failed and offers it again", async () => {
    await mount(fixture.result);
    await vi.waitFor(() => expect(line("error")).toBe(fixture.result.error.message));
    expect(line("error")).toContain("Use your own transcription server or command instead.");
    expect(offered()).toEqual(["install"]);
  });

  it("shows a refusal, and keeps following the device", async () => {
    await mount(ABSENT);
    await vi.waitFor(() => expect(offered()).toEqual(["install"]));
    answers["transcription.engine_install"] = () => { throw new Error("Already being installed."); };
    status = at("unpacking");
    part("install").click();
    await vi.waitFor(() => expect(line("message")).toBe("Unpacking…"));
    expect(line("error")).toBe("Already being installed.");
  });

  it("offers nothing on a machine it is not built for", async () => {
    await mount({ ...ABSENT, offer: null });
    await vi.waitFor(() => expect(line("message")).toBe("Build has no transcription engine for this machine."));
    expect(offered()).toEqual([]);
  });

  it("asks an older machine to update, and asks it nothing", async () => {
    await mount(ABSENT, ["transcription.start"]);
    await vi.waitFor(() => expect(line("message")).toBe("Update Build on this device to use this transcriber."));
    expect(offered()).toEqual([]);
    expect(asked("transcription.engine_status")).toEqual([]);
  });

  it("saves the choice with no settings of its own", async () => {
    await mount(at("installed"));
    find("form").dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    await vi.waitFor(() => expect(panelLine("status")).toBe("Saved."));
    expect(asked("transcription.configure")).toEqual([{ mode: "off", transcriber: "built_in" }]);
    expect(line("message")).toBe("Installed on Laptop.");
  });

  it("stops asking once the panel has gone", async () => {
    await mount(at("downloading"));
    await vi.waitFor(() => expect(offered()).toEqual(["cancel"]));
    document.body.innerHTML = "";
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    const reads = asked("transcription.engine_status").length;
    await new Promise((resolve) => { setTimeout(resolve, 40); });
    expect(asked("transcription.engine_status")).toHaveLength(reads);
  });
});
