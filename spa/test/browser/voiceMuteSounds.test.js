import { expect, it } from "vitest";
import { loadBrowserModules, useLayoutSession } from "./layoutHarness.mjs";

const browser = await useLayoutSession();
const REPLY_BLOCKS = 60;
const WINDOW = 0.02;

function strength(samples, rate, pitch) {
  let sine = 0, cosine = 0;
  samples.forEach((sample, index) => {
    sine += sample * Math.sin(2 * Math.PI * pitch * index / rate);
    cosine += sample * Math.cos(2 * Math.PI * pitch * index / rate);
  });
  return 2 * Math.hypot(sine, cosine) / samples.length;
}

function windows(samples, rate) {
  const size = Math.round(WINDOW * rate);
  return Array.from({ length: Math.floor(samples.length / size) }, (_, index) => samples.slice(index * size, (index + 1) * size));
}

/** The notes in a recording, as [pitch, second it began]. */
function notes(samples, rate) {
  const found = [];
  let last = { high: 0, low: 0 };
  windows(samples, rate).forEach((part, index) => {
    const now = { high: strength(part, rate, 659.3), low: strength(part, rate, 494) };
    const pitch = now.high > now.low ? "high" : "low";
    if (now[pitch] > 0.06 && now[pitch] > 1.5 * last[pitch]) found.push([pitch, index * WINDOW]);
    last = now;
  });
  return found.filter(([pitch, at], index) => !index || found[index - 1][0] !== pitch || at - found[index - 1][1] > 0.05);
}

// The microphone here hears the speaker with no echo cancellation, which is worse than any real device.
it.each([24_000, 48_000])("plays each sound once over a reply, and leaves the reply alone, at %i Hz", async (nativeRate) => {
  await browser.withPage(async ({ page, basePath }) => {
    await loadBrowserModules(page, { voiceAudio: "src/core/voiceAgent/audio.js" }, basePath);
    await page.evaluate(({ sampleRate, blocks }) => {
      const button = document.createElement("button");
      button.textContent = "Start";
      document.body.append(button);
      let context, speaker;
      class RecordedContext extends AudioContext {
        constructor(options) { super({ ...options, sampleRate }); context = this; }
        get destination() { return speaker ?? super.destination; }
      }
      const recorded = [];
      const mediaDevices = {
        async getUserMedia() {
          // On the audio thread, so a busy page loses none of the recording.
          await context.audioWorklet.addModule(URL.createObjectURL(new Blob([`
            registerProcessor("recorder", class extends AudioWorkletProcessor {
              process([[samples]]) { this.port.postMessage(samples ? samples.slice() : new Float32Array(128)); return true; }
            });`], { type: "text/javascript" })));
          const recorder = new AudioWorkletNode(context, "recorder");
          recorder.port.onmessage = ({ data }) => recorded.push(...data);
          recorder.connect(context.destination);
          speaker = context.createGain();
          speaker.connect(recorder);
          const microphone = context.createMediaStreamDestination();
          speaker.connect(new DelayNode(context, { delayTime: 0.06 })).connect(microphone);
          return microphone.stream;
        },
      };
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      async function run() {
        const credits = [], took = [];
        let next = 0;
        const audio = window.__layoutModules.voiceAudio.startVoiceAudio({
          Context: RecordedContext, mediaDevices,
          onCapture: () => true,
          onHeard: () => took.push("speech"),
          onBargeIn: () => took.push("interruption"),
          onFailure: (code) => took.push(code),
          onConsumed: (id, played) => { credits.push([id, played]); speak(); },
        });
        function speak() {
          const pcm = new Int16Array(960).map((_, i) => Math.sin(2 * Math.PI * 200 * i / 24_000) * 3000);
          while (next < blocks && audio.play(new Uint8Array(pcm.buffer), next)) next++;
        }
        const change = (enabled) => { audio.setCapture(enabled); audio.chime(enabled); };
        await audio.ready;
        audio.setCapture(true);
        await wait(200);
        const from = recorded.length;
        speak();
        await wait(300);
        change(false);
        await wait(700);
        change(true);
        await wait(700);
        change(false);
        change(true);
        while (credits.length < blocks) await wait(20);
        await wait(200);
        audio.stop();
        return { recorded: recorded.slice(from), credits, took };
      }
      button.onclick = () => { globalThis.voiceTest = run(); };
    }, { sampleRate: nativeRate, blocks: REPLY_BLOCKS });
    await page.getByRole("button", { name: "Start" }).click();
    const { recorded, credits, took } = await page.evaluate(() => globalThis.voiceTest);
    const heard = notes(recorded, nativeRate);
    // Mute, then Unmute, then a quick pair. That Unmute sounds with the microphone's next block, so on a
    // slow machine the Mute before it may reach its second note.
    expect(heard.map(([pitch]) => pitch).join(" ")).toMatch(/^high low low high high (low )?low high$/);
    expect(heard[1][1] - heard[0][1]).toBeCloseTo(0.13, 1);
    expect(heard[3][1] - heard[2][1]).toBeCloseTo(0.13, 1);
    expect(credits).toEqual(Array.from({ length: REPLY_BLOCKS }, (_, id) => [id, true]));
    const reply = windows(recorded, nativeRate).map((part) => strength(part, nativeRate, 200) > 0.05);
    expect(reply.lastIndexOf(true) - reply.indexOf(true) + 1).toBe(reply.filter(Boolean).length);
    expect(reply.filter(Boolean).length * WINDOW).toBeCloseTo(REPLY_BLOCKS * 0.04, 1);
    expect(took).toEqual([]);
  });
}, 20_000);
