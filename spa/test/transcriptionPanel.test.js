// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import saved from "../../fixtures/api/v1/transcription.settings.json";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const { mountTranscription, serverNote, transcriptionPanelHtml } = await import("../src/core/transcriptionPanel.js");
const { rememberDeviceMethodSupport } = await import("../src/core/deviceMethodSupport.js");
const { readCached, wipeCache } = await import("../src/core/localCache.js");
const { transcriptionAddress } = await import("../src/core/transcriptionSettings.js");

const SETTINGS = saved.result;
const OFF = { mode: "off", transcriber: "server", ready: false, server: { url: "", model: "", key_set: false }, command: { program: "", args: [] } };
let host, held, call, configured, tested;
const find = (selector) => host.querySelector(selector);
const at = (name) => find(`#transcription-${name}`);
const line = (name) => find(`[data-transcription=${name}]`).textContent;
const type = (name, value) => { at(name).value = value; at(name).dispatchEvent(new Event("input", { bubbles: true })); };
const choose = (name, value) => {
  at(name).value = value;
  for (const event of ["input", "change"]) at(name).dispatchEvent(new Event(event, { bubbles: true }));
};
const save = () => find("form").dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));

async function mount(settings, serves = ["transcription.start"]) {
  held = settings;
  await rememberDeviceMethodSupport("d1", serves);
  document.body.innerHTML = `<div id="host">${transcriptionPanelHtml("Laptop")}</div>`;
  host = document.querySelector("#host");
  mountTranscription(host, { callRpc: call, deviceId: "d1", deviceName: () => "Laptop" });
  await vi.waitFor(() => expect(line("unavailable")).not.toBe("Loading…"));
}

beforeEach(async () => {
  document.body.innerHTML = "";
  await wipeCache();
  configured = (params) => ({ ...held, ...params, ready: true, server: { url: params.server?.url || "", model: params.server?.model || "", key_set: Boolean(params.server?.key) } });
  tested = { job_id: "job", state: "done", text: "Thank you." };
  call = vi.fn(async (method, params) => ({
    "transcription.settings": () => held,
    "transcription.configure": () => configured(params),
    "transcription.start": () => tested,
  })[method]());
});

describe("who hears the recordings", () => {
  it.each([
    ["http://127.0.0.1:8000", "This address is on Laptop itself."],
    ["http://localhost:8000/v1", "This address is on Laptop itself."],
    ["http://[::1]:8000", "This address is on Laptop itself."],
    ["https://api.example.com/v1", "api.example.com receives the audio of every recording that is transcribed."],
    ["http://127.0.0.1.example.com", "127.0.0.1.example.com receives the audio of every recording that is transcribed."],
    ["api.exam", ""],
  ])("says it for %s", (address, note) => expect(serverNote(address, "Laptop")).toBe(note));
});

describe("transcription settings", () => {
  it("shows what the machine holds, and never a key", async () => {
    await mount(SETTINGS);
    expect([at("transcriber").value, at("url").value, at("model").value])
      .toEqual(["server", "http://127.0.0.1:8000", "whisper-1"]);
    expect([at("key").value, at("key").placeholder]).toEqual(["", "Saved"]);
    expect(find("[data-transcriber=command]").hidden).toBe(true);
    expect(find("h2").textContent).toBe("Setup on Laptop");
    expect(host.textContent).toContain("Kept on Laptop and never shown again.");
    expect(host.textContent).toContain("A server on another machine receives the audio.");
  });

  it("asks an older machine to update, and asks it nothing", async () => {
    await mount(SETTINGS, ["settings.get"]);
    expect(line("unavailable")).toBe("Update Build on Laptop to use transcription.");
    expect(find("form").hidden).toBe(true);
    expect(call).not.toHaveBeenCalled();
  });

  it("saves a server and its key, and keeps the key out of the page and the cache", async () => {
    await mount(OFF);
    type("url", " https://api.example.com ");
    type("model", "whisper-1");
    type("key", "a-secret");
    save();
    await vi.waitFor(() => expect(line("status")).toBe("Saved."));
    expect(call).toHaveBeenCalledWith("transcription.configure", {
      transcriber: "server", server: { url: "https://api.example.com", model: "whisper-1", key: "a-secret" },
    });
    expect([at("key").value, at("key").placeholder]).toEqual(["", "Saved"]);
    expect(JSON.stringify(await readCached(transcriptionAddress("d1")))).not.toContain("a-secret");
  });

  it("leaves the stored key alone unless it is removed", async () => {
    await mount(SETTINGS);
    save();
    await vi.waitFor(() => expect(line("status")).toBe("Saved."));
    expect(call.mock.calls.at(-1)[1].server).toEqual({ url: "http://127.0.0.1:8000", model: "whisper-1" });
    await mount(SETTINGS);
    find("[data-transcription=forget]").click();
    save();
    await vi.waitFor(() => expect(line("status")).toBe("Saved."));
    expect(call.mock.calls.at(-1)[1].server.key).toBe("");
  });

  it("saves a command with one argument to a line", async () => {
    await mount(OFF);
    choose("transcriber", "command");
    expect(find("[data-transcriber=server]").hidden).toBe(true);
    type("program", "/usr/bin/transcribe");
    type("args", "--file\n{audio}\n\n--language en\n");
    save();
    await vi.waitFor(() => expect(line("status")).toBe("Saved."));
    expect(call.mock.calls.at(-1)[1]).toEqual({
      transcriber: "command", command: { program: "/usr/bin/transcribe", args: ["--file", "{audio}", "--language en"] },
    });
  });

  it("keeps what was typed when the machine refuses it", async () => {
    await mount(OFF);
    type("url", "nonsense");
    configured = () => { throw new Error("Enter the server’s address."); };
    save();
    await vi.waitFor(() => expect(line("error")).toBe("Enter the server’s address."));
    expect(at("url").value).toBe("nonsense");
    expect(line("status")).toBe("");
  });

  it("saves, then says whether the transcriber works or why not", async () => {
    await mount(SETTINGS);
    const test = find("[data-transcription=test]");
    test.click();
    expect(test.disabled).toBe(true);
    await vi.waitFor(() => expect(line("status")).toBe("The test passed. The transcriber works."));
    expect(call.mock.calls.map(([method]) => method).slice(-2)).toEqual(["transcription.configure", "transcription.start"]);
    expect(test.disabled).toBe(false);
    tested = { job_id: null, state: "failed", code: "server_refused_key", message: "The server refused the key." };
    test.click();
    await vi.waitFor(() => expect(line("error")).toBe("The server refused the key."));
  });
});
