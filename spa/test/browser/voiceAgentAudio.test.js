import { expect, it } from "vitest";
import { loadBrowserModules, useLayoutSession } from "./layoutHarness.mjs";

const browser = await useLayoutSession();
const BURST_BLOCKS = 11;
const PLAYBACK_DELAY = 300;

it.each([24_000, 44_100, 48_000])("round-trips 24 kHz voice PCM through Chromium at %i Hz", async (nativeRate) => {
  await browser.withPage(async ({ page, basePath }) => {
    await loadBrowserModules(page, { voiceAudio: "src/core/voiceAgent/audio.js" }, basePath);
    await page.evaluate(({ sampleRate, burstBlocks, delay }) => {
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
              if (playbackStarted && credits.length < burstBlocks) captureDuringPlayback = true;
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
            await new Promise((resolve) => setTimeout(resolve, delay));
            playbackStarted = true;
            for (let i = 0; i < burstBlocks; i++) {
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
    }, { sampleRate: nativeRate, burstBlocks: BURST_BLOCKS, delay: PLAYBACK_DELAY });
    await page.getByRole("button", { name: "Start" }).click();
    await expect(page.evaluate(() => globalThis.voiceTest)).resolves.toEqual({
      captureDuringPlayback: true, observedOutput: true,
      credits: Array.from({ length: BURST_BLOCKS }, (_, block) => [block, true]),
      rate: nativeRate, trackState: "ended",
    });
  });
}, 20_000);

// The tone plays only until the microphone reopens, so any sound in the blocks
// sent after that was heard by the microphone while it was still off.
// Like a real microphone, this one delivers its sound a little late.
it.each([24_000, 44_100, 48_000])("sends nothing from before the microphone reopens at %i Hz", async (nativeRate) => {
  await browser.withPage(async ({ page, basePath }) => {
    await loadBrowserModules(page, {
      controller: "src/core/voiceAgent/controller.js", session: "src/core/voiceAgent/session.js",
      wss: "src/core/voiceAgent/wss.js", audio: "src/core/voiceAgent/audio.js",
      descriptor: "src/core/voiceAgent/descriptor.js",
    }, basePath);
    await page.evaluate((sampleRate) => {
      const { controller, session, wss, audio, descriptor } = window.__layoutModules;
      const button = document.createElement("button");
      button.textContent = "Start";
      document.body.append(button);

      let context, volume;
      class NativeContext extends AudioContext {
        constructor(options) {
          super({ ...options, sampleRate });
          context = this;
        }
      }
      const mediaDevices = {
        async getUserMedia() {
          const tone = context.createOscillator();
          volume = context.createGain();
          const delivery = new DelayNode(context, { delayTime: 0.02 });
          const destination = context.createMediaStreamDestination();
          tone.connect(volume).connect(delivery).connect(destination);
          tone.start();
          return destination.stream;
        },
      };
      const peaks = [];
      class FakeSocket extends EventTarget {
        protocol = descriptor.VOICE_PROTOCOL;
        extensions = "";
        readyState = 1;
        bufferedAmount = 0;
        close() {}
        send(bytes) {
          const frame = JSON.parse(new TextDecoder().decode(bytes));
          if (frame.kind !== "input_audio_buffer.append") return;
          const pcm = Uint8Array.from(atob(frame.audio), (byte) => byte.charCodeAt(0));
          peaks.push(new Int16Array(pcm.buffer).reduce((peak, sample) => Math.max(peak, Math.abs(sample)), 0));
        }
      }
      const openSocket = (options) => {
        const socket = new FakeSocket();
        const opened = wss.attachVoiceSocket(socket, { ...options, controls: true });
        const created = { v: 1, stream: crypto.randomUUID(), seq: 0, kind: "session.created" };
        socket.dispatchEvent(new MessageEvent("message", { data: new TextEncoder().encode(JSON.stringify(created)).buffer }));
        return opened;
      };
      const voice = controller.createVoiceController({
        connect: (options) => session.connectVoiceSession({
          ...options, schema: () => [], authority: { current: () => true, open: openSocket },
          startAudio: (audioOptions) => audio.startVoiceAudio({ ...audioOptions, Context: NativeContext, mediaDevices }),
        }),
      });

      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const sent = async (ready) => {
        const from = peaks.length;
        const deadline = performance.now() + 900;
        while (!ready(peaks.slice(from))) {
          if (performance.now() > deadline) throw new Error(`No microphone audio: ${voice.state().error}`);
          await wait(5);
        }
        return peaks.slice(from);
      };
      const unmute = () => voice.setMuted(false);
      const ways = {
        unmute: { close: () => voice.setMuted(true), reopen: unmute },
        hold: {
          close: () => { voice.setHold(true); voice.setMuted(true); },
          whileClosed: () => voice.setHold(false),
          reopen: unmute,
        },
        restart: {
          close: () => voice.interrupt("audio_stalled"),
          whileClosed: () => voice.start(),
          reopen: unmute,
        },
        pushToTalk: { close: () => voice.setMode("ptt"), reopen: () => voice.press("button") },
        pushAgain: { close: () => voice.release(), reopen: () => voice.press("button") },
      };
      const heardAfter = async ({ close, whileClosed, reopen }) => {
        volume.gain.value = 1;
        await sent((blocks) => blocks.at(-1) > 10_000);
        close();
        const count = peaks.length;
        await wait(40);
        await whileClosed?.();
        await wait(90);
        const sentWhileClosed = peaks.length - count;
        volume.gain.value = 0;
        reopen();
        return { sentWhileClosed, loudest: Math.max(...(await sent((blocks) => blocks.length >= 3))) };
      };

      button.onclick = () => {
        globalThis.voiceTest = (async () => {
          voice.configure({ enabled: true, providerDeviceId: "test-device" });
          await voice.start();
          const heard = {};
          for (const [way, steps] of Object.entries(ways)) heard[way] = await heardAfter(steps);
          return heard;
        })().finally(voice.stop);
      };
    }, nativeRate);
    await page.getByRole("button", { name: "Start" }).click();
    const nothing = { sentWhileClosed: 0, loudest: 0 };
    await expect(page.evaluate(() => globalThis.voiceTest)).resolves.toEqual({
      unmute: nothing, hold: nothing, restart: nothing, pushToTalk: nothing, pushAgain: nothing,
    });
  });
}, 20_000);

it.each([
  { pauseMs: 300, expected: "recovered" },
  { pauseMs: 1150, expected: "recovered" },
  { pauseMs: 1900, expected: "audio_stalled" },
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
        const deadline = setTimeout(() => done.resolve("test_timeout"), 3500 + pauseMs);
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

it("lets Chromium free the audio of finished voice sessions", async () => {
  await browser.withPage(async ({ page, basePath }) => {
    await loadBrowserModules(page, { voiceAudio: "src/core/voiceAgent/audio.js" }, basePath);
    await page.evaluate(() => {
      const button = document.createElement("button");
      button.textContent = "Cycle";
      button.onclick = () => { globalThis.cycle = startAndStop(); };
      document.body.append(button);
      async function startAndStop() {
        let context;
        class SilentMicContext extends AudioContext { constructor(options) { super(options); context = this; } }
        const audio = window.__layoutModules.voiceAudio.startVoiceAudio({
          Context: SilentMicContext,
          mediaDevices: { getUserMedia: async () => context.createMediaStreamDestination().stream },
        });
        await audio.ready;
        audio.startCapture();
        await new Promise((resolve) => setTimeout(resolve, 50));
        const closed = new Promise((resolve) => {
          context.onstatechange = () => { if (context.state === "closed") resolve(); };
        });
        audio.stop();
        await closed;
      }
    });
    const cycles = 5;
    for (let i = 0; i < cycles; i++) {
      await page.click("button");
      await page.evaluate(() => globalThis.cycle);
    }
    const devtools = await page.context().newCDPSession(page);
    const liveContexts = async () => {
      await devtools.send("HeapProfiler.collectGarbage");
      const { result } = await devtools.send("Runtime.evaluate", { expression: "AudioContext.prototype", objectGroup: "count" });
      const { objects } = await devtools.send("Runtime.queryObjects", { prototypeObjectId: result.objectId, objectGroup: "count" });
      const count = await devtools.send("Runtime.callFunctionOn", {
        objectId: objects.objectId, functionDeclaration: "function () { return this.filter((found) => !Object.hasOwn(found, 'constructor')).length; }", returnByValue: true,
      });
      await devtools.send("Runtime.releaseObjectGroup", { objectGroup: "count" });
      return count.result.value;
    };
    // Chromium can keep the latest one. Without the end message it keeps them all.
    await expect.poll(liveContexts, { timeout: 5000 }).toBeLessThanOrEqual(1);
  });
});

it("adds no audio nodes however often the microphone is muted and unmuted", async () => {
  await browser.withPage(async ({ page, basePath }) => {
    await loadBrowserModules(page, { voiceAudio: "src/core/voiceAgent/audio.js" }, basePath);
    await page.evaluate(() => {
      const button = document.createElement("button");
      button.textContent = "Start";
      button.onclick = () => { globalThis.started = start(); };
      document.body.append(button);
      async function start() {
        let context;
        class SilentMicContext extends AudioContext { constructor(options) { super(options); context = this; } }
        const audio = window.__layoutModules.voiceAudio.startVoiceAudio({
          Context: SilentMicContext,
          mediaDevices: { getUserMedia: async () => context.createMediaStreamDestination().stream },
        });
        await audio.ready;
        audio.setCapture(true);
        globalThis.muteAndUnmute = async (times) => {
          for (let i = 0; i < times; i++) {
            for (const enabled of [false, true]) {
              audio.setCapture(enabled);
              audio.chime(enabled);
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 500));
        };
      }
    });
    await page.click("button");
    await page.evaluate(() => globalThis.started);
    const devtools = await page.context().newCDPSession(page);
    await devtools.send("Performance.enable");
    const liveNodes = async () => {
      await devtools.send("HeapProfiler.collectGarbage");
      const { metrics } = await devtools.send("Performance.getMetrics");
      return metrics.find(({ name }) => name === "AudioHandlers").value;
    };
    await page.evaluate(() => globalThis.muteAndUnmute(5));
    const before = await liveNodes();
    expect(before).toBeGreaterThan(0);
    await page.evaluate(() => globalThis.muteAndUnmute(30));
    // Chromium frees a disconnected microphone source only when its context closes.
    expect(await liveNodes()).toBeLessThanOrEqual(before);
  });
}, 20_000);
