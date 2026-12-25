// Recording, transcribing and editing the text in a real composer, and the
// settings behind it (#556). A tone stands in for the microphone and a fixture
// for the machine, so nobody is recorded and nothing is sent anywhere.

import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { useToneForMicrophone } from "./toneMicrophone.mjs";
import {
  answer, asked, captureSettled, DEVICE, engineIs, MACHINE_MODULES, OFF, overflow, record, SETTINGS, settledStyles, SIZES, standUp,
} from "./transcribingMachine.mjs";

const browser = await useLayoutSession();
const MODULES = {
  ...MACHINE_MODULES, app: "src/app.js", page: "src/views/deviceSettingsPage.js",
  composer: "src/core/composer.js", thread: "src/core/thread.js", voice: "src/core/voiceAvailability.js",
};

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
