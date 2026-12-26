// A machine that transcribes, for the browser tests of recording: a fixture
// stands in for its bridge and a tone for the microphone, so nobody is recorded
// and nothing is sent anywhere.

import { captureLayout } from "./layoutHarness.mjs";

export const SIZES = [{ label: "desktop", width: 1280, height: 820 }, { label: "phone", width: 390, height: 760 }];
export const DEVICE = "laptop";
export const SETTINGS = {
  mode: "when_needed", transcriber: "server", ready: true,
  server: { url: "http://127.0.0.1:8000", model: "whisper-1", key_set: true },
  command: { program: "", args: [] },
};
export const OFF = {
  ...SETTINGS, mode: "off", ready: false, server: { url: "", model: "", key_set: false },
};
const ENGINE = {
  state: "not_installed", downloaded_bytes: 0, error: null,
  offer: {
    release: "engine-1", language: "English", download_bytes: 183_178_517, installed_bytes: 173_640_607, memory_bytes: 400_000_000,
    notices: [
      { name: "sherpa-onnx", licence: "Apache-2.0", url: "https://github.com/k2-fsa/sherpa-onnx" },
      { name: "ONNX Runtime, © Microsoft Corporation, and the parts it lists", licence: "MIT", url: "https://github.com/microsoft/onnxruntime/blob/v1.28.2/ThirdPartyNotices.txt" },
    ],
  },
};
/** What `standUp` needs loaded. */
export const MACHINE_MODULES = {
  cache: "src/core/localCache.js", contexts: "src/core/deviceContexts.js",
  events: "src/core/changeEvents.js", support: "src/core/deviceMethodSupport.js",
};

/** One machine that serves transcription. `window.__machine` is its script:
 *  `job` answers `transcription.status`, and `calls` is what it was asked. */
export function standUp(page, settings, { live = false } = {}) {
  return page.evaluate(async ({ deviceId, settings, engine, live }) => {
    const { cache, contexts, events, support } = window.__layoutModules;
    const serves = ["cancel", "configure", "engine_cancel", "engine_install", "engine_remove", "engine_status", "settings", "start", "status"].map((name) => `transcription.${name}`);
    if (live) serves.push("transcription.live", "transcription.live_start", "transcription.live_append", "transcription.live_status", "transcription.live_cancel");
    const greeting = { api_version: live ? "3.74.0" : "3.73.0", capabilities: ["transcription", "transcription.engine", ...serves], bridge_epoch: "fixture" };
    const machine = window.__machine = { settings, engine, job: { state: "running" }, calls: [] };
    const answers = {
      "session.hello": () => greeting,
      "project.list": () => ({ projects: [] }),
      "models.list": () => ({ default_provider: "claude", providers: [{ id: "claude", models: [{ id: "opus", label: "Opus" }] }] }),
      "bridge.update_status": () => ({ state: "idle", running_version: "0.2.0" }),
      "settings.get": () => ({ projects_dir: "/home/ada/Projects", default_harness: "claude", agent_modes: {}, isolation: "worktree" }),
      "transcription.settings": () => machine.settings,
      // As the bridge does: what is not sent stays as it was.
      "transcription.configure": ({ server = {}, command = {}, ...chosen }) => {
        const { key, ...address } = server;
        const known = machine.settings.server;
        machine.settings = {
          ...machine.settings, ...chosen, ready: true,
          server: { ...known, ...address, key_set: key === undefined ? known.key_set : Boolean(key) },
          command: { ...machine.settings.command, ...command },
        };
        return machine.settings;
      },
      "transcription.engine_status": () => machine.engine,
      "transcription.engine_install": () => (machine.engine = { ...engine, state: "downloading", downloaded_bytes: 64_000_000 }),
      "transcription.engine_cancel": () => (machine.engine = engine),
      "transcription.engine_remove": () => (machine.engine = engine),
      "transcription.start": () => ({ job_id: "job-1", state: "running" }),
      "transcription.status": () => ({ job_id: "job-1", ...machine.job }),
      "transcription.cancel": () => ({}),
      "transcription.live_start": () => ({ session_id: "live-1" }),
      "transcription.live_append": () => {
        if (machine.interrupted) throw new Error("Disconnected");
        return machine.words;
      },
      "transcription.live_status": () => machine.words,
      "transcription.live_cancel": () => ({}),
    };
    contexts.adoptDeviceSession({
      deviceId, close() {}, peer() {}, onCarrier() {}, onPush() {},
      call: async (method, params) => {
        machine.calls.push([method, params]);
        return structuredClone((answers[method] || (() => ({})))(params));
      },
    });
    await support.rememberDeviceMethodSupport(deviceId, serves);
    await cache.writeCached({ deviceId, entityId: "", kind: "transcription" }, settings);
    // What its models take, as the app's own model picker keeps it.
    await cache.writeCached({ deviceId, entityId: "", kind: "models" }, answers["models.list"]());
    window.__greet = () => events.greetBridge(async () => greeting, { deviceId });
  }, { deviceId: DEVICE, settings, engine: ENGINE, live });
}

export const asked = (page, method) => page.evaluate((name) => window.__machine.calls
  .filter(([called]) => called === name).map(([, params]) => params), method);
export const answer = (page, job) => page.evaluate((next) => { window.__machine.job = next; }, job);
export const engineIs = (page, more) => page.evaluate((next) => Object.assign(window.__machine, { engine: { ...window.__machine.engine, ...next } }), more);
export const overflow = (page, selector) => page.locator(selector).evaluate((element) => element.getBoundingClientRect().right - innerWidth);

export const settledStyles = (page) => page.evaluate(() => Promise.all(document.getAnimations()
  .filter((animation) => Number.isFinite(animation.effect.getComputedTiming().endTime))
  .map((animation) => animation.finished.catch(() => {}))));

/** A picture of the state the composer settles in, not of the fade into it. */
export async function captureSettled(page, name) {
  await settledStyles(page);
  await captureLayout(page, name);
}

export const record = async (page, title = "Dictate a message") => {
  await page.locator(`.composer-mic[title="${title}"][aria-disabled="false"]`).click();
  await page.locator(".composer-voice-time", { hasText: "0:01 / 2:30" }).waitFor();
};
