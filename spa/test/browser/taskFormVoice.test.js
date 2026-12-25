// Dictating a new task's description in the real form (#638), standing in the
// Tasks tab and in the inbox's create panel.

import { expect, it } from "vitest";
import { loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import { useToneForMicrophone } from "./toneMicrophone.mjs";
import {
  answer, asked, captureSettled, DEVICE, MACHINE_MODULES, OFF, overflow, record, SETTINGS, SIZES, standUp,
} from "./transcribingMachine.mjs";

const browser = await useLayoutSession();
const DICTATE = "Dictate the description";
const PLACES = { tracker: '<div id="form"></div>', inbox: '<div class="inbox-create" style="padding:14px"><div id="form"></div></div>' };
const CASES = [{ label: "narrow phone", width: 320, height: 640 }, ...SIZES]
  .flatMap((size) => Object.keys(PLACES).map((place) => ({ ...size, place, name: `${place}-${size.label.replace(" ", "-")}` })));

async function mountForm(page, basePath, place, settings) {
  await mountLayout(page, `<div id="tabbody">${PLACES[place]}</div>`, {
    basePath,
    styles: `@import url("${basePath}src/styles/tasks.css"); @import url("${basePath}src/styles/inboxCreate.css");
      body { display:block; } #tabbody { height:100vh; overflow:auto; padding-top:16px; box-sizing:border-box; }`,
  });
  await loadBrowserModules(page, { ...MACHINE_MODULES, form: "src/core/taskComposer.js" }, basePath);
  await page.evaluate(useToneForMicrophone);
  await standUp(page, settings);
  await page.evaluate(async (deviceId) => {
    window.__filed = [];
    window.__open = () => window.__layoutModules.form.openTaskComposer(document.querySelector("#form"), {
      deviceId, projectId: "proj-1", projectName: "Build", columns: null, options: [], catalog: { providers: [] },
      callRpc: async (method, params) => { window.__filed.push([method, params]); return { task: { id: "task-1" } }; },
    });
    window.__form = window.__open();
    await window.__greet();
  }, DEVICE);
}

it.each(CASES)("dictates the description in the $place form on $label", async ({ place, name, width, height }) => {
  await browser.withPage(async ({ page, basePath }) => {
    await mountForm(page, basePath, place, SETTINGS);
    await page.locator("#task-new-summary").fill("Fix the second step");
    await page.locator("#task-new-body").fill("Seen today.");
    const fits = async () => {
      expect(await overflow(page, ".task-compose")).toBeLessThanOrEqual(0);
      expect(await page.locator(".task-compose-body").evaluate((box) => box.scrollWidth - box.clientWidth)).toBeLessThanOrEqual(0);
    };
    const size = async (selector) => {
      const box = await page.locator(selector).boundingBox();
      return Math.min(box.width, box.height);
    };
    await page.locator(`.composer-mic[title="${DICTATE}"]`).waitFor();
    expect(await size(".composer-mic")).toBeGreaterThanOrEqual(36);
    await fits();
    await captureSettled(page, `task-form-idle-${name}.png`);

    await record(page, DICTATE);
    const [discard, stop, panel, field] = await Promise.all(["[data-voice=discard]", "[data-voice=stop]", ".composer-voice", ".task-compose-body"]
      .map((selector) => page.locator(selector).boundingBox()));
    expect(discard.x).toBeLessThan(stop.x);
    expect(Math.min(discard.width, stop.width, stop.height)).toBeGreaterThanOrEqual(36);
    expect(stop.x + stop.width).toBeLessThanOrEqual(panel.x + panel.width);
    expect(Math.abs(panel.y - field.y)).toBeLessThanOrEqual(1);
    expect(await page.locator("[data-compose-file]").isDisabled()).toBe(true);
    await fits();
    await captureSettled(page, `task-form-recording-${name}.png`);

    await page.mouse.dblclick(stop.x + stop.width / 2, stop.y + stop.height / 2);
    await page.locator(".composer-voice-words", { hasText: "Transcribing…" }).waitFor();
    await captureSettled(page, `task-form-working-${name}.png`);
    await answer(page, { state: "failed", code: "server_unreachable", message: "The transcription server could not be reached." });
    await page.locator(".composer-voice-words.is-error").waitFor();
    await page.locator("[data-compose-file]").click();
    await page.locator(".task-compose-error", { hasText: "Retry or delete the recording" }).waitFor();
    await fits();
    await captureSettled(page, `task-form-failed-${name}.png`);

    const text = `The build fails on the second step. ${"It says that the lock is held. ".repeat(6)}`;
    await answer(page, { state: "done", text });
    await page.locator("[data-voice=retry]").click();
    await page.waitForFunction(() => document.querySelector("#task-new-body").value.endsWith("is held."));
    const body = page.locator("#task-new-body");
    expect(await body.inputValue()).toBe(`Seen today. ${text.trim()}`);
    expect(await body.evaluate((element) => element === document.activeElement)).toBe(true);
    // Open to the whole text, or as far as the form lets it.
    const { shown, whole } = await body.evaluate((element) => ({
      shown: element.clientHeight, whole: Math.min(element.scrollHeight, Number.parseFloat(getComputedStyle(element).maxHeight) || Infinity),
    }));
    expect(shown).toBeGreaterThanOrEqual(whole - 2);
    expect(await page.evaluate(() => window.__filed)).toEqual([]);
    await fits();
    await captureSettled(page, `task-form-text-${name}.png`);
    await page.locator("[data-compose-file]").click();
    await page.waitForFunction(() => window.__filed.length === 1);
    const [[method, params]] = await page.evaluate(() => window.__filed);
    expect([method, params.body, params.attachments]).toEqual(["tasks.create", `Seen today. ${text.trim()}`, undefined]);
  }, { width, height });
}, 60_000);

it("turns the microphone off when the form closes and brings the text back with the draft", async () => {
  await browser.withPage(async ({ page, basePath }) => {
    await mountForm(page, basePath, "tracker", SETTINGS);
    await page.locator("#task-new-body").fill("Seen today.");
    await page.evaluate(() => {
      const ask = navigator.mediaDevices.getUserMedia;
      navigator.mediaDevices.getUserMedia = async (...wanted) => (window.__stream = await ask(...wanted));
    });
    await record(page, DICTATE);
    await page.evaluate(() => window.__form.close());
    await page.waitForFunction(() => window.__stream.getTracks().every(({ readyState }) => readyState === "ended"));
    expect(await asked(page, "transcription.start")).toEqual([]);
    await answer(page, { state: "done", text: "Kept." });
    await page.evaluate(() => { window.__form = window.__open(); });
    await page.waitForFunction(() => document.querySelector("#task-new-body").value === "Seen today. Kept.");
  }, SIZES[1]);
}, 60_000);

it("shows no microphone while transcription is off", async () => {
  await browser.withPage(async ({ page, basePath }) => {
    await mountForm(page, basePath, "tracker", OFF);
    await page.locator("#task-new-body").fill("Typed.");
    expect(await page.locator(".composer-mic").isVisible()).toBe(false);
  }, SIZES[1]);
}, 60_000);
