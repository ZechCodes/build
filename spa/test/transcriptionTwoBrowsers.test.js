// @vitest-environment jsdom
// Two browsers of one account and the devices between them: what choosing in
// one does to the other, which is still on "As set on each device".
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { beforeEach, expect, it, vi } from "vitest";

const ACCOUNT = "00000000-0000-4000-8000-000000000673";
const DEAF = false, HEARS = true;
let devices;

/** What a bridge keeps and answers, whichever browser asks. */
const bridge = (mode) => {
  const one = { settings: { mode, ready: true }, configured: [], recordings: 0 };
  one.answers = {
    "transcription.settings": () => one.settings,
    "transcription.configure": (params) => {
      one.configured.push(params);
      return (one.settings = { ...one.settings, ...params });
    },
    "transcription.start": () => {
      if (one.settings.mode === "off") return { job_id: null, state: "failed", code: "turned_off", message: "Transcription is off." };
      one.recordings += 1;
      return { job_id: "job", state: "done", text: "Hello." };
    },
  };
  return one;
};

/** A browser of its own: its own storage and its own copy of the app. */
async function browser() {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  vi.stubGlobal("BroadcastChannel", undefined); // which never leaves a browser
  const { App } = await import("../src/appState.js");
  const { adoptDeviceSession } = await import("../src/core/deviceContexts.js");
  const { rememberDeviceMethodSupport } = await import("../src/core/deviceMethodSupport.js");
  const { captureSettingsAccount } = await import("../src/core/settingsAccount.js");
  const { machineTakesRecordings, watchChosenTranscription } = await import("../src/core/chosenTranscription.js");
  const { readTranscriptionChoice, saveTranscriptionChoice } = await import("../src/core/transcriptionChoice.js");
  App.devices = Object.keys(devices).map((id) => ({ id, name: id, status: "online" }));
  for (const [deviceId, { answers }] of Object.entries(devices)) {
    adoptDeviceSession({ deviceId, close() {}, peer() {}, onCarrier() {}, onPush() {},
      call: async (method, params) => (answers[method] || (() => ({})))(params) });
    await rememberDeviceMethodSupport(deviceId, ["transcription.start"]);
  }
  // Its storage is opened now, while it is the one that stands.
  expect(await readTranscriptionChoice(captureSettingsAccount())).toEqual({ mode: "", deviceId: "" });
  return {
    async choose(mode, deviceId) {
      if (mode !== "off") await machineTakesRecordings(deviceId, { mayTurnOn: true });
      await saveTranscriptionChoice(captureSettingsAccount(), { mode, deviceId });
    },
    /** Which of a chat's recordings become text here, by whether its model hears. */
    async chatOn(deviceId) {
      const watched = watchChosenTranscription(deviceId, () => {});
      await vi.waitFor(() => expect(watched.decided()).toBe(true));
      await watched.refresh();
      return { call: watched.call, text: () => [DEAF, HEARS].map((hears) => watched.becomesText(hears)) };
    },
  };
}

beforeEach(() => {
  document.head.innerHTML = `<meta name="build-account-id" content="${ACCOUNT}">`;
  devices = { desk: bridge("off"), laptop: bridge("off") };
});

it("turns text on in the other browser only for chats on the chosen device, and only where the model cannot listen", async () => {
  const one = await browser();
  const other = await browser();
  expect((await other.chatOn("desk")).text()).toEqual([false, false]);
  await one.choose("always", "desk");

  // Where it was chosen, every recording becomes text on that device.
  const chosen = await one.chatOn("laptop");
  await vi.waitFor(() => expect(chosen.text()).toEqual([true, true]));
  await chosen.call("transcription.start", { audio_b64: "YQ==" });
  expect([devices.desk.recordings, devices.laptop.recordings]).toEqual([1, 0]);

  // The other goes by each device, and "always" never reached the device.
  const onDesk = await other.chatOn("desk");
  await vi.waitFor(() => expect(onDesk.text()).toEqual([true, false]));
  expect((await other.chatOn("laptop")).text()).toEqual([false, false]);
  expect([devices.desk.configured, devices.laptop.configured]).toEqual([[{ mode: "when_needed" }], []]);
});

it("changes nothing in the other browser when the device was already on, or when recordings are turned off", async () => {
  devices.desk = bridge("always");
  const one = await browser();
  const other = await browser();
  await one.choose("when_needed", "desk");
  await one.choose("off", "");
  const onDesk = await other.chatOn("desk");
  await vi.waitFor(() => expect(onDesk.text()).toEqual([true, true]));
  expect(devices.desk.configured).toEqual([]);
  expect((await one.chatOn("desk")).text()).toEqual([false, false]);
});
