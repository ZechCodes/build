import { expect, it } from "vitest";
import { loadBrowserModules, useLayoutSession } from "./layoutHarness.mjs";

const browser = await useLayoutSession();

it.each([
  { playbackDelay: 0, blocks: 3 },
  { playbackDelay: 300, blocks: 11 },
])("renders every 24 kHz playback block after a $playbackDelay ms gap in Chromium", async ({ playbackDelay, blocks }) => {
  await browser.withPage(async ({ page, basePath }) => {
    await loadBrowserModules(page, { voiceAudio: "src/core/voiceAgent/audio.js" }, basePath);
    await page.evaluate(({ playbackDelay, blocks }) => {
      const { startVoiceAudio } = window.__layoutModules.voiceAudio;
      const button = document.createElement("button");
      button.textContent = "Start";
      document.body.append(button);

      let context, tone, track, analyser;
      class MeasuredContext extends AudioContext {
        constructor(options) {
          super(options);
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
          let playbackStarted = false;
          let captureDuringPlayback = false;
          let observedOutput = false;
          const credits = [];
          const done = Promise.withResolvers();
          const audio = startVoiceAudio({
            Context: MeasuredContext, WorkletNode: MeasuredWorklet, mediaDevices,
            onFailure: (code) => done.reject(new Error(code)),
            onCapture(pcm) {
              const samples = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
              let crossings = 0;
              for (let offset = 2; offset < pcm.length; offset += 2) {
                if (samples.getInt16(offset, true) > 0 && samples.getInt16(offset - 2, true) <= 0) crossings++;
              }
              if (crossings < 38 || crossings > 42) return;
              if (playbackStarted && credits.length < blocks) captureDuringPlayback = true;
              if (credits.length === blocks) done.resolve();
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
            if (playbackDelay) await new Promise((resolve) => setTimeout(resolve, playbackDelay));
            playbackStarted = true;
            for (let i = 0; i < blocks; i++) {
              if (!audio.play(pcm, i)) throw new Error("playback reservation refused");
            }
            await done.promise;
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
    }, { playbackDelay, blocks });
    await page.getByRole("button", { name: "Start" }).click();
    await expect(page.evaluate(() => globalThis.voiceTest)).resolves.toEqual({
      captureDuringPlayback: true, observedOutput: true, credits: Array.from({ length: blocks }, (_, id) => [id, true]),
      rate: 24_000, trackState: "ended",
    });
  });
}, 20_000);

it.each([
  { pauseMs: 300, expected: "recovered" },
  { pauseMs: 1150, expected: "audio_stalled" },
])("handles a $pauseMs ms pause on Chromium's main thread", async ({ pauseMs, expected }) => {
  await browser.withPage(async ({ page, basePath }) => {
    await loadBrowserModules(page, { voiceAudio: "src/core/voiceAgent/audio.js" }, basePath);
    await page.evaluate((pauseMs) => {
      const { startVoiceAudio } = window.__layoutModules.voiceAudio;
      const button = document.createElement("button");
      button.textContent = "Start";
      document.body.append(button);

      let context, track, lastCapturedAt, resumedAt;
      let pendingFromPause = 0;
      let forwardedFromPause = 0;
      class MeasuredContext extends AudioContext {
        constructor(options) {
          super(options);
          context = this;
        }
      }
      class MeasuredWorklet extends AudioWorkletNode {
        constructor(context, name, options) {
          super(context, name, options);
          if (name !== "build-voice-capture") return;
          this.port.addEventListener("message", ({ data }) => {
            if (data.kind !== "capture") return;
            lastCapturedAt = data.capturedAt;
            if (resumedAt !== undefined && lastCapturedAt < resumedAt) pendingFromPause++;
          });
        }
      }
      const mediaDevices = {
        async getUserMedia() {
          const tone = context.createOscillator();
          const destination = context.createMediaStreamDestination();
          tone.connect(destination);
          tone.start();
          [track] = destination.stream.getAudioTracks();
          return destination.stream;
        },
      };
      const result = Promise.withResolvers();
      globalThis.voiceTest = result.promise;
      button.onclick = async () => {
        const done = Promise.withResolvers();
        const audio = startVoiceAudio({
          Context: MeasuredContext, WorkletNode: MeasuredWorklet, mediaDevices,
          onFailure: (code) => done.resolve(code),
          onCapture() {
            if (resumedAt === undefined) {
              const end = performance.now() + pauseMs;
              while (performance.now() < end) { /* Block delivery while the worklet keeps rendering. */ }
              resumedAt = context.currentTime;
            } else if (lastCapturedAt < resumedAt) {
              forwardedFromPause++;
            } else {
              done.resolve("recovered");
            }
          },
        });
        const deadline = setTimeout(() => done.resolve("test_timeout"), 3500);
        try {
          await audio.ready;
          audio.startCapture();
          const outcome = await done.promise;
          const trackStateBeforeStop = track.readyState;
          audio.stop();
          result.resolve({ outcome, pendingFromPause, forwardedFromPause, trackStateBeforeStop, trackState: track.readyState });
        } catch (error) {
          result.reject(error);
        } finally {
          audio.stop();
          clearTimeout(deadline);
        }
      };
    }, pauseMs);
    await page.getByRole("button", { name: "Start" }).click();
    const result = await page.evaluate(() => globalThis.voiceTest);
    expect(result).toMatchObject({
      outcome: expected, forwardedFromPause: 0,
      trackStateBeforeStop: expected === "recovered" ? "live" : "ended", trackState: "ended",
    });
    if (expected === "recovered") {
      expect(result.pendingFromPause).toBeGreaterThan(0);
      expect(result.pendingFromPause).toBeLessThanOrEqual(3);
    }
  });
}, 20_000);
