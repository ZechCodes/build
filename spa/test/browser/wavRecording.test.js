// What a browser records, decoded by that browser and written as the WAV the
// machine's transcriber takes.

import { expect, it } from "vitest";
import { loadBrowserModules, useLayoutSession } from "./layoutHarness.mjs";

const browser = await useLayoutSession();

/** Record a 440 Hz tone as `mimeType`, and measure the WAV made of it. */
const recorded = (page, mimeType) => page.evaluate(async (type) => {
  if (!MediaRecorder.isTypeSupported(type)) return null;
  const { recordingAsWav } = window.__layoutModules.wav;
  const context = new AudioContext({ sampleRate: 48_000 });
  await context.resume();
  const tone = context.createOscillator();
  tone.frequency.value = 440;
  const out = context.createMediaStreamDestination();
  tone.connect(out);
  tone.start();
  const recorder = new MediaRecorder(out.stream, { mimeType: type });
  const chunks = [];
  recorder.ondataavailable = ({ data }) => chunks.push(data);
  const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
  recorder.start(100);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  recorder.stop();
  await stopped;
  const view = new DataView(await (await recordingAsWav(new Blob(chunks, { type }))).arrayBuffer());
  const word = (at) => String.fromCharCode(...new Uint8Array(view.buffer, at, 4));
  let crossings = 0;
  const from = 44 + 16_000 / 2;
  const samples = 16_000 / 2;
  for (let index = 1; index < samples; index++) {
    if (view.getInt16(from + index * 2, true) > 0 && view.getInt16(from + index * 2 - 2, true) <= 0) crossings++;
  }
  return {
    words: [word(0), word(8), word(12), word(36)],
    format: [view.getUint16(20, true), view.getUint16(22, true), view.getUint32(24, true), view.getUint16(34, true)],
    sizes: [view.getUint32(4, true) === view.byteLength - 8, view.getUint32(40, true) === view.byteLength - 44],
    seconds: (view.byteLength - 44) / 32_000,
    hertz: crossings * 2,
  };
}, mimeType);

it("turns a WebM recording into 16 kHz mono WAV", { timeout: 30_000 }, async () => {
  await browser.withPage(async ({ page, basePath }) => {
    await loadBrowserModules(page, { wav: "src/core/wavRecording.js" }, basePath);
    const wav = await recorded(page, "audio/webm;codecs=opus");
    expect(wav).toMatchObject({ words: ["RIFF", "WAVE", "fmt ", "data"], format: [1, 1, 16_000, 16], sizes: [true, true] });
    expect(wav.seconds).toBeGreaterThan(0.8);
    expect(Math.abs(wav.hertz - 440)).toBeLessThan(20);
    // Safari's container, where this browser can record it.
    const mp4 = await recorded(page, "audio/mp4");
    console.info(`audio/mp4: ${mp4 ? JSON.stringify(mp4) : "this browser cannot record it"}`);
    if (mp4) expect(Math.abs(mp4.hertz - 440)).toBeLessThan(20);
  });
});

it("says when a recording cannot be read", { timeout: 30_000 }, async () => {
  await browser.withPage(async ({ page, basePath }) => {
    await loadBrowserModules(page, { wav: "src/core/wavRecording.js" }, basePath);
    const said = await page.evaluate(() => window.__layoutModules.wav.recordingAsWav(new Blob(["not sound"])).catch((error) => error.message));
    expect(said).toBe("This browser could not read the recording.");
  });
});
