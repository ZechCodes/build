import { expect, it } from "vitest";
import { loadBrowserModules, useLayoutSession } from "./layoutHarness.mjs";

const browser = await useLayoutSession();
const BURST_BLOCKS = 8;

it.each([24_000, 44_100, 48_000])("round-trips 24 kHz voice PCM through Chromium at %i Hz", async (nativeRate) => {
  await browser.withPage(async ({ page, basePath }) => {
    await loadBrowserModules(page, { voiceAudio: "src/core/voiceAgent/audio.js" }, basePath);
    await page.evaluate(({ sampleRate, burstBlocks }) => {
      const { startVoiceAudio } = window.__layoutModules.voiceAudio;
      const button = document.createElement("button");
      button.textContent = "Start";
      document.body.append(button);

      let context, tone, track, analyser;
      class MeasuredContext extends AudioContext {
        constructor(options) {
          super({ ...options, sampleRate });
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
          let captureCount = 0;
          let reopened;
          const credits = [];
          const done = Promise.withResolvers();
          const audio = startVoiceAudio({
            Context: MeasuredContext, WorkletNode: MeasuredWorklet, mediaDevices,
            onFailure: (code) => done.reject(new Error(code)),
            onCapture(pcm) {
              captureCount++;
              const samples = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
              let crossings = 0;
              for (let offset = 2; offset < pcm.length; offset += 2) {
                if (samples.getInt16(offset, true) > 0 && samples.getInt16(offset - 2, true) <= 0) crossings++;
              }
              if (reopened) { reopened.resolve(crossings); return; }
              if (crossings < 38 || crossings > 42) return;
              if (credits.length < burstBlocks) captureDuringPlayback = true;
              if (credits.length === burstBlocks) done.resolve();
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
            for (let i = 0; i < burstBlocks; i++) {
              if (!audio.play(pcm, i)) throw new Error("playback reservation refused");
            }
            await done.promise;
            audio.setCapture(false);
            const countWhenClosed = captureCount;
            tone.frequency.value = 2000;
            await new Promise((resolve) => setTimeout(resolve, 90));
            if (captureCount !== countWhenClosed) throw new Error("Muted capture reached the renderer");
            reopened = Promise.withResolvers();
            audio.setCapture(true);
            const firstLiveCrossings = await Promise.race([reopened.promise, new Promise((_, reject) => {
              setTimeout(() => reject(new Error("Capture did not reopen")), 500);
            })]);
            if (firstLiveCrossings < 78 || firstLiveCrossings > 82) {
              throw new Error("Pre-mute audio reached the reopened capture block");
            }
            tone.stop();
            audio.stop();
            resolve({ captureDuringPlayback, observedOutput, credits, rate: context.sampleRate, trackState: track.readyState });
          } catch (error) {
            reject(error);
          } finally {
            audio.stop();
            clearInterval(measure);
            clearTimeout(deadline);
          }
        };
      });
    }, { sampleRate: nativeRate, burstBlocks: BURST_BLOCKS });
    await page.getByRole("button", { name: "Start" }).click();
    await expect(page.evaluate(() => globalThis.voiceTest)).resolves.toEqual({
      captureDuringPlayback: true, observedOutput: true,
      credits: Array.from({ length: BURST_BLOCKS }, (_, block) => [block, true]),
      rate: nativeRate, trackState: "ended",
    });
  });
}, 20_000);
