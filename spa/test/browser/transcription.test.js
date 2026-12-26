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
  ...MACHINE_MODULES, app: "src/app.js", page: "src/views/appSettingsPage.js", ui: "src/core/localUiStore.js", choice: "src/core/transcriptionChoice.js",
  composer: "src/core/composer.js", thread: "src/core/thread.js", voice: "src/core/voiceAvailability.js",
};

const PAGE_SIZES = [
  { label: "320", width: 320, height: 640 }, { label: "390", width: 390, height: 760 }, { label: "1440", width: 1440, height: 900 },
];
const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const signIn = (page) => page.evaluate((id) => document.head.insertAdjacentHTML("beforeend", `<meta name="build-account-id" content="${id}">`), ACCOUNT);

/** The choice this browser holds, and one it held before the page opened. */
const savedChoice = (page) => page.evaluate((id) => window.__layoutModules.choice.readTranscriptionChoice({ id, current: () => true }), ACCOUNT);
const holdChoice = (page, choice) => page.evaluate(([id, held]) =>
  window.__layoutModules.choice.saveTranscriptionChoice({ id, current: () => true }, held), [ACCOUNT, choice]);

const shell = '<div id="shell"><div id="view"><div id="view-body"><main id="root"></main></div></div></div><div id="scrim"></div>';
const LAPTOP = { id: DEVICE, name: "Laptop", status: "online", fingerprint: "fixture-key" };
const DESKTOP = { id: "desktop", name: "Desktop in the back room", status: "offline", fingerprint: "other-key" };

async function openSettings(page, basePath, { settings = OFF, devices = [LAPTOP], choice } = {}) {
  await page.route("**/api/devices", (route) => route.fulfill({ json: { devices } }));
  await mountLayout(page, shell, { basePath });
  await loadBrowserModules(page, MODULES, basePath);
  await signIn(page);
  await page.evaluate(async (paired) => {
    const { app, cache } = window.__layoutModules;
    app.App.devices = paired;
    app.App.gated = false;
    history.replaceState(null, "", "#/account/settings/transcription");
    app.initRouter();
    await cache.writeCached(cache.DEVICES_ADDRESS, paired);
  }, devices);
  if (choice) await holdChoice(page, choice);
  await standUp(page, settings);
  await page.evaluate(async () => {
    void window.__layoutModules.page.renderAppSettings();
    await window.__greet();
  });
  await page.locator("#transcription-mode:enabled").waitFor();
}

/** A chat with an agent on the laptop, whose model hears recordings or not. */
async function mountChat(page, basePath, { hears = false, choice } = {}) {
  await mountLayout(page, '<div id="tabbody"><main id="composer-host"></main></div>', {
    basePath, styles: "body { display:block; } #tabbody { height:100vh; display:flex; align-items:flex-end; } #composer-host { width:100%; max-width:760px; margin:0 auto; padding:12px; box-sizing:border-box; }",
  });
  await loadBrowserModules(page, MODULES, basePath);
  await page.evaluate(useToneForMicrophone);
  if (choice) {
    await signIn(page);
    await holdChoice(page, choice);
  }
  await standUp(page, SETTINGS);
  await page.evaluate(async ([deviceId, takesSound, devices]) => {
    const { composer, thread, voice } = window.__layoutModules;
    window.__layoutModules.app.App.devices = devices;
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
      voice: { key: "chat-1", deviceId, availability: (catalog) => takesSound ? { enabled: true, reason: "" } : voice.voiceAvailability(catalog, { provider: "claude", model: "opus" }) },
    });
    await window.__greet();
  }, [DEVICE, hears, [LAPTOP, DESKTOP]]);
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
}

const status = (page, words) => page.locator("[data-choice=status]", { hasText: words }).waitFor();

for (const { label, ...size } of PAGE_SIZES) {
  it(`chooses and sets up a transcriber for this browser at ${label} px`, async () => {
    await browser.withPage(async ({ page, basePath }) => {
      await openSettings(page, basePath);
      const panel = "[data-transcription=panel]";
      const shot = async (name, part = panel) => {
        await page.locator(part).scrollIntoViewIfNeeded();
        expect(await overflow(page, part)).toBeLessThanOrEqual(0);
        await captureLayout(page, `transcription-settings-${name}-${label}.png`);
      };
      // The only device there is is already picked, and nothing is chosen yet.
      expect(await page.locator("#transcription-mode").inputValue()).toBe("");
      expect(await page.locator("#transcription-device").inputValue()).toBe(DEVICE);
      await shot("unset", ".voice-settings-provider");

      await page.locator("#transcription-mode").selectOption("always");
      await status(page, "Not saved. Set up a transcriber on Laptop first.");
      expect((await savedChoice(page)).mode).toBe("");
      await shot("not-saved", ".transcription-choice-status");

      await page.locator("#transcription-url").fill("https://speech.example.com");
      await page.locator("#transcription-model").fill("whisper-1");
      await page.locator("#transcription-key").fill("fixture-key");
      await page.locator("[data-transcription=note]", { hasText: "speech.example.com receives the audio" }).waitFor();
      await answer(page, { state: "failed", code: "server_refused_key", message: "The transcription server refused the key." });
      await page.locator("[data-transcription=test]").click();
      await page.locator("[data-transcription=error]", { hasText: "refused the key" }).waitFor();
      // With a transcriber set up, the choice that waited for it is saved, and
      // the device's own switch goes no further than it has to.
      await page.waitForFunction(() => document.querySelector("[data-choice=status]").textContent === "");
      expect(await savedChoice(page)).toEqual({ mode: "always", deviceId: DEVICE });
      expect((await asked(page, "transcription.configure")).flatMap(({ mode }) => mode ?? [])).toEqual(["when_needed"]);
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

it.each(PAGE_SIZES)("names a chosen device that cannot be asked at $label px", async ({ label, ...size }) => {
  await browser.withPage(async ({ page, basePath }) => {
    await openSettings(page, basePath, { settings: SETTINGS, devices: [LAPTOP, DESKTOP], choice: { mode: "always", deviceId: DESKTOP.id } });
    await status(page, "Desktop in the back room isn’t connected. Recordings are kept until it answers.");
    expect(await page.locator("#transcription-device").inputValue()).toBe(DESKTOP.id);
    for (const part of [".voice-settings-provider", ".transcription-choice-status", "[data-choice=setup]"]) {
      expect(await overflow(page, part)).toBeLessThanOrEqual(0);
    }
    await captureLayout(page, `transcription-settings-away-${label}.png`);
  }, size);
}, 60_000);

it.each(PAGE_SIZES)("says what choosing a device that is off does before it is saved at $label px", async ({ label, ...size }) => {
  await browser.withPage(async ({ page, basePath }) => {
    const held = { mode: "always", deviceId: DESKTOP.id };
    await openSettings(page, basePath, { settings: { ...SETTINGS, mode: "off" }, devices: [LAPTOP, DESKTOP], choice: held });
    await page.locator("#transcription-device").selectOption(DEVICE);
    await status(page, "Not saved yet. Transcription is off on Laptop.");
    await page.locator("#transcription-turns-on-note", { hasText: "Choosing Laptop also turns transcription on there" }).waitFor();
    expect(await savedChoice(page)).toEqual(held);
    expect(await asked(page, "transcription.configure")).toEqual([]);
    for (const part of [".transcription-choice-status", "#transcription-turns-on-note"]) expect(await overflow(page, part)).toBeLessThanOrEqual(0);
    await captureLayout(page, `transcription-settings-turns-on-${label}.png`);

    await page.locator("[data-choice=action]", { hasText: "Turn it on" }).click();
    await page.waitForFunction(() => document.querySelector("[data-choice=status]").textContent === "");
    expect(await savedChoice(page)).toEqual({ mode: "always", deviceId: DEVICE });
    expect(await asked(page, "transcription.configure")).toEqual([{ mode: "when_needed" }]);
    await page.locator("#transcription-turns-on-note").waitFor({ state: "hidden" });
    await captureLayout(page, `transcription-settings-chosen-${label}.png`);
  }, size);
}, 60_000);

it.each(PAGE_SIZES)("keeps a recording its chosen device cannot take, and offers the sound at $label px", async ({ label, ...size }) => {
  await browser.withPage(async ({ page, basePath }) => {
    await mountChat(page, basePath, { hears: true, choice: { mode: "always", deviceId: DESKTOP.id } });
    await record(page);
    await page.locator("[data-voice=stop]").click();
    await page.locator(".composer-voice-words.is-error", { hasText: "Desktop in the back room isn’t connected." }).waitFor();
    for (const name of ["discard", "sound", "retry"]) expect(await page.locator(`[data-voice=${name}]`).isVisible()).toBe(true);
    expect(await overflow(page, ".composer")).toBeLessThanOrEqual(0);
    expect(await overflow(page, ".composer-voice-choices")).toBeLessThanOrEqual(0);
    // Room to read the reason, with no word broken across lines.
    expect((await page.locator(".composer-voice-words").boundingBox()).width).toBeGreaterThanOrEqual(140);
    await captureSettled(page, `transcription-chosen-away-${label}.png`);

    await page.locator("[data-voice=sound]").click();
    await page.locator("#send:enabled").waitFor();
    // The laptop the chat is on could transcribe, and is never asked to.
    expect(await asked(page, "transcription.start")).toEqual([]);
  }, size);
}, 60_000);
