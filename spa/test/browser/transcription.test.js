// Recording, transcribing and editing the text in a real composer, and the
// settings behind it (#556). A tone stands in for the microphone and a fixture
// for the machine, so nobody is recorded and nothing is sent anywhere.

import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { useToneForMicrophone } from "./toneMicrophone.mjs";

const browser = await useLayoutSession();
const SIZES = [{ label: "desktop", width: 1280, height: 820 }, { label: "phone", width: 390, height: 760 }];
const DEVICE = "laptop";
const SETTINGS = {
  mode: "when_needed", transcriber: "server", ready: true,
  server: { url: "http://127.0.0.1:8000", model: "whisper-1", key_set: true },
  command: { program: "", args: [] },
};
const OFF = {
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
const MODULES = {
  app: "src/app.js", cache: "src/core/localCache.js", contexts: "src/core/deviceContexts.js",
  events: "src/core/changeEvents.js", page: "src/views/deviceSettingsPage.js",
  support: "src/core/deviceMethodSupport.js",
  composer: "src/core/composer.js", thread: "src/core/thread.js", voice: "src/core/voiceAvailability.js",
};

/** One machine that serves transcription. `window.__machine` is its script:
 *  `job` answers `transcription.status`, and `calls` is what it was asked. */
function standUp(page, settings) {
  return page.evaluate(async ({ deviceId, settings, engine }) => {
    const { cache, contexts, events, support } = window.__layoutModules;
    const serves = ["cancel", "configure", "engine_cancel", "engine_install", "engine_remove", "engine_status", "settings", "start", "status"].map((name) => `transcription.${name}`);
    const greeting = { api_version: "3.73.0", capabilities: ["transcription", "transcription.engine", ...serves], bridge_epoch: "fixture" };
    const machine = window.__machine = { settings, engine, job: { state: "running" }, calls: [] };
    const answers = {
      "session.hello": () => greeting,
      "project.list": () => ({ projects: [] }),
      "models.list": () => ({ default_provider: "claude", providers: [{ id: "claude", models: [{ id: "opus", label: "Opus" }] }] }),
      "bridge.update_status": () => ({ state: "idle", running_version: "0.2.0" }),
      "settings.get": () => ({ projects_dir: "/home/ada/Projects", default_harness: "claude", agent_modes: {}, isolation: "worktree" }),
      "transcription.settings": () => machine.settings,
      "transcription.configure": ({ mode, transcriber, server = {}, command = {} }) => {
        const { key, ...address } = server;
        const known = machine.settings.server;
        machine.settings = {
          mode, transcriber, ready: true,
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
  }, { deviceId: DEVICE, settings, engine: ENGINE });
}

const asked = (page, method) => page.evaluate((name) => window.__machine.calls
  .filter(([called]) => called === name).map(([, params]) => params), method);
const answer = (page, job) => page.evaluate((next) => { window.__machine.job = next; }, job);
const engineIs = (page, more) => page.evaluate((next) => Object.assign(window.__machine, { engine: { ...window.__machine.engine, ...next } }), more);
const overflow = (page, selector) => page.locator(selector).evaluate((element) => element.getBoundingClientRect().right - innerWidth);

const settledStyles = (page) => page.evaluate(() => Promise.all(document.getAnimations()
  .filter((animation) => Number.isFinite(animation.effect.getComputedTiming().endTime))
  .map((animation) => animation.finished.catch(() => {}))));

/** A picture of the state the composer settles in, not of the fade into it. */
async function captureSettled(page, name) {
  await settledStyles(page);
  await captureLayout(page, name);
}

async function mountChat(page, basePath) {
  await mountLayout(page, '<div id="tabbody"><main id="composer-host"></main></div>', {
    basePath, styles: "body { display:block; } #tabbody { height:100vh; display:flex; align-items:flex-end; } #composer-host { width:100%; max-width:760px; margin:0 auto; padding:12px; box-sizing:border-box; }",
  });
  await loadBrowserModules(page, MODULES, basePath);
  await page.evaluate(useToneForMicrophone);
  await standUp(page, SETTINGS);
  await page.evaluate(async (deviceId) => {
    const { composer, thread, voice } = window.__layoutModules;
    const host = document.querySelector("#composer-host");
    host.innerHTML = composer.composerHtml({
      inputId: "chat", sendId: "send", hintId: "hint", placeholder: "Message", attachable: true, voice: true,
    });
    let draft = "Please look at this.";
    window.__sent = [];
    thread.wireThreadComposer(host, {
      ids: { input: "chat", send: "send", hint: "hint" },
      readDraft: () => draft, writeDraft: (next) => { draft = next; },
      upload: async () => { throw new Error("The recording must not be uploaded."); },
      onSubmit: async (text, options) => { window.__sent.push([text, options?.attachments ?? []]); },
      voice: { key: "chat-1", deviceId, availability: (catalog) => voice.voiceAvailability(catalog, { provider: "claude", model: "opus" }) },
    });
    await window.__greet();
  }, DEVICE);
}

const record = async (page) => {
  await page.locator('.composer-mic[title="Dictate a message"][aria-disabled="false"]').click();
  await page.locator(".composer-voice-time", { hasText: "0:01 / 2:30" }).waitFor();
};

for (const { label, ...size } of [{ label: "narrow phone", width: 320, height: 640 }, ...SIZES]) {
  it(`stands Delete at the left and the only Stop at the right on ${label}`, async () => {
    await browser.withPage(async ({ page, basePath }) => {
      await mountChat(page, basePath);
      await record(page);
      const row = await page.locator(".composer-voice").evaluate((panel) => [...panel.children].map((part) => {
        const { left, right, width, height } = part.getBoundingClientRect();
        return { name: part.dataset.voice || part.classList[0], left, right, width, height };
      }));
      expect(row.map(({ name }) => name)).toEqual(["discard", "composer-voice-time", "composer-voice-wave", "stop"]);
      row.slice(1).forEach(({ left }, index) => expect(left).toBeGreaterThanOrEqual(row[index].right));
      for (const { width, height } of [row[0], row[3]]) expect(Math.min(width, height)).toBeGreaterThanOrEqual(36);
      expect(row[2].width).toBeGreaterThan(80);
      const edge = await page.locator(".composer").evaluate((box) => box.getBoundingClientRect().right);
      expect(row[3].right).toBeLessThanOrEqual(edge);
      expect(await overflow(page, ".composer")).toBeLessThanOrEqual(0);

      // The pointer still rests on the microphone, as a tap leaves it on a phone.
      await settledStyles(page);
      const red = await page.evaluate(() => {
        const probe = Object.assign(document.createElement("i"), { style: "color:var(--red)" });
        document.body.append(probe);
        return getComputedStyle(probe).color;
      });
      expect(await page.locator(".composer-mic:hover").evaluate((mic) => [getComputedStyle(mic).color, getComputedStyle(mic).opacity])).toEqual([red, "1"]);
      expect(await page.locator("#send").isDisabled()).toBe(true);
      expect(await page.locator('[aria-label^="Stop"]').count()).toBe(1);

      // A second tap in the same place does not throw the recording away.
      const { x, y, width, height } = await page.locator("[data-voice=stop]").boundingBox();
      await page.mouse.dblclick(x + width / 2, y + height / 2);
      await page.locator(".composer-voice-words", { hasText: "Transcribing…" }).waitFor();
      await answer(page, { state: "done", text: "Kept." });
      await page.waitForFunction(() => document.querySelector("#chat").value === "Please look at this. Kept.");
    }, size);
  }, 60_000);
}

for (const { label, ...size } of SIZES) {
  it(`puts the text of a recording after the draft on ${label}`, async () => {
    await browser.withPage(async ({ page, basePath }) => {
      await mountChat(page, basePath);
      await record(page);
      await captureSettled(page, `transcription-recording-${label}.png`);

      await page.locator("[data-voice=stop]").click();
      await page.locator(".composer-voice-words", { hasText: "Transcribing…" }).waitFor();
      await captureSettled(page, `transcription-working-${label}.png`);

      await answer(page, { state: "failed", code: "server_unreachable", message: "The transcription server could not be reached." });
      await page.locator(".composer-voice-words.is-error", { hasText: "could not be reached" }).waitFor();
      expect(await overflow(page, ".composer")).toBeLessThanOrEqual(0);
      await captureSettled(page, `transcription-failed-${label}.png`);
      // Nobody touches the composer, but it does not close over the recording.
      await page.clock.install();
      const shape = () => page.locator(".composer").evaluate(({ classList }) => ["is-expanded", "is-stacked"].filter((name) => classList.contains(name)));
      await page.evaluate(() => document.activeElement.blur());
      await page.mouse.click(5, 5);
      await page.clock.fastForward(20_000);
      expect(await shape()).toEqual(["is-expanded", "is-stacked"]);
      expect(await page.locator("[data-voice=retry]").isVisible()).toBe(true);
      expect(await page.locator("[data-voice=discard]").isVisible()).toBe(true);

      await answer(page, { state: "done", text: "The build fails on the second step." });
      await page.locator("[data-voice=retry]").click();
      await page.waitForFunction(() => document.querySelector("#chat").value.endsWith("second step."));
      expect(await page.locator("#chat").inputValue()).toBe("Please look at this. The build fails on the second step.");
      expect(await page.locator(".composer-voice").isVisible()).toBe(false);
      expect(await page.locator("#send").isEnabled()).toBe(true);
      await captureSettled(page, `transcription-text-${label}.png`);
      // The text it added is a draft, which keeps a line of its own.
      await page.evaluate(() => document.activeElement.blur());
      await page.mouse.click(5, 5);
      await page.clock.fastForward(20_000);
      await page.waitForFunction(() => !document.querySelector(".composer").classList.contains("is-expanded"));
      expect(await shape()).toEqual(["is-stacked"]);

      // Both attempts sent the one format the machine takes, and nothing was sent as a message.
      const starts = await asked(page, "transcription.start");
      expect(starts).toHaveLength(2);
      for (const { audio_b64: audio } of starts) expect(atob(audio.slice(0, 16)).startsWith("RIFF")).toBe(true);
      expect(await page.evaluate(() => window.__sent)).toEqual([]);
    }, size);
  }, 60_000);

  it(`sets up and tests a server on ${label}`, async () => {
    await browser.withPage(async ({ page, basePath }) => {
      await mountLayout(page, '<div id="shell"><div id="view"><div id="view-body"><main id="root"></main></div></div></div><div id="scrim"></div>', { basePath });
      await loadBrowserModules(page, MODULES, basePath);
      await page.evaluate(async (id) => {
        const { app, cache } = window.__layoutModules;
        const devices = [{ id, name: "Laptop", status: "online", fingerprint: "fixture-key" }];
        app.App.devices = devices;
        app.App.gated = false;
        history.replaceState(null, "", `#/device/${id}/settings/transcription`);
        app.initRouter();
        await cache.writeCached(cache.DEVICES_ADDRESS, devices);
      }, DEVICE);
      await standUp(page, OFF);
      await page.evaluate(async () => {
        void window.__layoutModules.page.renderDeviceSettingsPage();
        await window.__greet();
      });
      const panel = "[data-transcription=panel]";
      const shot = async (name) => {
        await page.locator(panel).scrollIntoViewIfNeeded();
        await captureLayout(page, `transcription-settings-${name}-${label}.png`);
      };
      await page.locator("#transcription-mode").waitFor();
      expect(await page.locator("#transcription-mode").inputValue()).toBe("off");
      await shot("off");

      await page.locator("#transcription-mode").selectOption("always");
      await page.locator("#transcription-url").fill("https://speech.example.com");
      await page.locator("#transcription-model").fill("whisper-1");
      await page.locator("#transcription-key").fill("fixture-key");
      await page.locator("[data-transcription=note]", { hasText: "speech.example.com receives the audio" }).waitFor();
      await answer(page, { state: "failed", code: "server_refused_key", message: "The transcription server refused the key." });
      await page.locator("[data-transcription=test]").click();
      await page.locator("[data-transcription=error]", { hasText: "refused the key" }).waitFor();
      expect(await page.locator("#transcription-key").inputValue()).toBe("");
      await shot("refused");

      await answer(page, { state: "done", text: "" });
      await page.locator("[data-transcription=test]").click();
      await page.locator("[data-transcription=status]", { hasText: "The test passed." }).waitFor();
      expect(await overflow(page, panel)).toBeLessThanOrEqual(0);
      await shot("passed");
      expect((await asked(page, "transcription.start")).every((params) => Object.keys(params).length === 0)).toBe(true);

      await page.locator("#transcription-transcriber").selectOption("command");
      await page.locator("#transcription-program").fill("/usr/local/bin/transcribe");
      await page.locator("#transcription-args").fill("--language\nen\n{audio}");
      await shot("command");

      await page.locator("#transcription-transcriber").selectOption("built_in");
      await page.locator("[data-engine=cost]", { hasText: "The download is 183 MB." }).waitFor();
      expect(await page.locator("[data-engine=cancel]").isVisible()).toBe(false);
      await page.locator("[data-engine=licences] summary").click();
      await shot("engine-offered");
      await page.locator("[data-engine=install]").click();
      await page.locator("[data-engine=received]", { hasText: "64 of 183 MB" }).waitFor();
      expect(await overflow(page, panel)).toBeLessThanOrEqual(0);
      await shot("engine-downloading");
      await engineIs(page, { state: "not_installed", error: { code: "download_changed", message: "The download has changed since this version of Build was made, so it was thrown away. Use your own transcription server or command instead." } });
      await page.locator("[data-engine=error]", { hasText: "The download has changed" }).waitFor();
      await shot("engine-changed");
      await page.locator("[data-engine=install]").click();
      await engineIs(page, { state: "installed" });
      await page.locator("[data-engine=message]", { hasText: "Installed on" }).waitFor();
      await shot("engine-installed");
    }, size);
  }, 60_000);
}
