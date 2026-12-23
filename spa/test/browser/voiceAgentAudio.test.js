import { expect, it } from "vitest";
import { loadBrowserModules, useLayoutSession } from "./layoutHarness.mjs";

const browser = await useLayoutSession();

it.each([44100, 48000])("moves synthetic audio through real worklets at %s Hz", async (rate) => {
  await browser.withPage(async ({ page, basePath }) => {
    await loadBrowserModules(page, { voiceAudio: "src/core/voiceAgent/audio.js" }, basePath);
    await page.evaluate((rate) => {
      const { startVoiceAudio } = window.__layoutModules.voiceAudio;
      const button = document.createElement("button");
      button.textContent = "Start";
      document.body.append(button);

      let context, tone, track, analyser;
      class FixedRateContext extends AudioContext {
        constructor(options) {
          super({ ...options, sampleRate: rate });
          context = this;
        }
      }
      class MeasuredWorklet extends AudioWorkletNode {
        constructor(context, name, options) {
          super(context, name, options);
          if (name !== "build-voice-playback") return;
          analyser = context.createAnalyser();
          analyser.fftSize = 256;
          super.connect(analyser);
        }
      }
      const mediaDevices = {
        async getUserMedia() {
          tone = context.createOscillator();
          tone.frequency.value = 1000;
          const destination = context.createMediaStreamDestination();
          tone.connect(destination);
          tone.start();
          [track] = destination.stream.getAudioTracks();
          return destination.stream;
        },
      };
      globalThis.voiceTest = new Promise((resolve, reject) => {
        button.onclick = async () => {
          let captureDuringPlayback = false;
          let observedOutput = false;
          const credits = [];
          const done = Promise.withResolvers();
          const audio = startVoiceAudio({
            Context: FixedRateContext, WorkletNode: MeasuredWorklet, mediaDevices,
            onFailure: (code) => done.reject(new Error(code)),
            onCapture(pcm) {
              const samples = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
              let crossings = 0;
              for (let offset = 2; offset < pcm.length; offset += 2) {
                if (samples.getInt16(offset, true) > 0 && samples.getInt16(offset - 2, true) <= 0) crossings++;
              }
              if (crossings < 38 || crossings > 42) return;
              if (credits.length < 3) captureDuringPlayback = true;
              if (credits.length === 3) done.resolve();
            },
            onConsumed: (id, played) => credits.push([id, played]),
          });
          const deadline = setTimeout(() => done.reject(new Error("worklet round trip stalled")), 3500);
          const waveform = new Float32Array(256);
          const measure = setInterval(() => {
            analyser?.getFloatTimeDomainData(waveform);
            observedOutput ||= waveform.some((sample) => Math.abs(sample) > 0.1);
          }, 5);
          try {
            await audio.ready;
            const pcm = new Uint8Array(1920);
            const samples = new DataView(pcm.buffer);
            for (let i = 0; i < 960; i++) samples.setInt16(i * 2, Math.sin(i / 8) * 15000, true);
            audio.startCapture();
            for (let i = 0; i < 3; i++) {
              if (!audio.play(pcm, i)) throw new Error("playback reservation refused");
            }
            await done.promise;
            tone.stop();
            audio.stop();
            resolve({ captureDuringPlayback, observedOutput, credits, trackState: track.readyState });
          } catch (error) {
            reject(error);
          } finally {
            audio.stop();
            clearInterval(measure);
            clearTimeout(deadline);
          }
        };
      });
    }, rate);
    await page.getByRole("button", { name: "Start" }).click();
    await expect(page.evaluate(() => globalThis.voiceTest)).resolves.toEqual({
      captureDuringPlayback: true, observedOutput: true, credits: [[0, true], [1, true], [2, true]], trackState: "ended",
    });
  });
}, 20_000);
