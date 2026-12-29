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

// What each microphone hears while it is off has a mark of its own, below zero.
// While it is on it hears a level that rises with time, so the first sample sent
// says how long after opening it was heard. The marks are read from what the
// bridge gets. Real microphones deliver sound late, and `track.enabled` acts
// only on what has been delivered.
it.each([
  { nativeRate: 24_000, lateMs: 25 }, { nativeRate: 44_100, lateMs: 25 }, { nativeRate: 48_000, lateMs: 25 },
  { nativeRate: 48_000, lateMs: 100 }, { nativeRate: 48_000, lateMs: 200 }, { nativeRate: 48_000, lateMs: 300 },
  { nativeRate: 48_000, lateMs: 600, reported: true },
])("sends nothing a microphone $lateMs ms late heard while it was off, at $nativeRate Hz", async (microphone) => {
  await browser.withPage(async ({ page, basePath }) => {
    await loadBrowserModules(page, {
      controller: "src/core/voiceAgent/controller.js", session: "src/core/voiceAgent/session.js",
      wss: "src/core/voiceAgent/wss.js", audio: "src/core/voiceAgent/audio.js",
      descriptor: "src/core/voiceAgent/descriptor.js",
    }, basePath);
    await page.evaluate(({ nativeRate, lateMs, reported }) => {
      const { controller, session, wss, audio, descriptor } = window.__layoutModules;
      const button = document.createElement("button");
      button.textContent = "Start";
      document.body.append(button);
      const LOWEST = 0.1, RISE = 0.1, HIGHEST = 0.9;

      let context, room, slow, quick, track;
      const stats = { maximumLatency: lateMs };
      let mark = 0;
      class NativeContext extends AudioContext {
        constructor(options) {
          super({ ...options, sampleRate: nativeRate });
          context = this;
        }
      }
      const through = (delayTime, destination) => {
        const chosen = context.createGain();
        room.connect(new DelayNode(context, { delayTime })).connect(chosen).connect(destination);
        return chosen.gain;
      };
      const hearsLive = () => {
        const now = context.currentTime;
        room.offset.cancelScheduledValues(now);
        room.offset.setValueAtTime(LOWEST, now);
        room.offset.linearRampToValueAtTime(HIGHEST, now + (HIGHEST - LOWEST) / RISE);
      };
      const hearsMuted = () => {
        mark -= 0.05;
        room.offset.cancelScheduledValues(context.currentTime);
        room.offset.setValueAtTime(mark, context.currentTime);
      };
      const mediaDevices = Object.assign(new EventTarget(), {
        async getUserMedia() {
          room = context.createConstantSource();
          room.channelCount = 1;
          const destination = new MediaStreamAudioDestinationNode(context, { channelCount: 1 });
          slow = through(lateMs / 1000, destination);
          quick = through(0.001, destination);
          quick.value = 0;
          hearsLive();
          room.start();
          [track] = destination.stream.getAudioTracks();
          if (reported) Object.defineProperty(track, "stats", { value: stats });
          return destination.stream;
        },
      });
      let samples = [];
      let blocks = 0;
      const leaked = new Set();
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
          const heard = Array.from(new Int16Array(pcm.buffer), (sample) => sample / 32767);
          blocks += 1;
          samples.push(...heard);
          heard.filter((sample) => sample < -0.02).forEach((sample) => leaked.add(sample.toFixed(2)));
        }
      }
      const openSocket = (options) => {
        const socket = new FakeSocket();
        const opened = wss.attachVoiceSocket(socket, { ...options, controls: true });
        const stream = crypto.randomUUID();
        let seq = 0;
        const says = (kind) => socket.dispatchEvent(new MessageEvent("message", {
          data: new TextEncoder().encode(JSON.stringify({ v: 1, stream, seq: seq++, kind })).buffer,
        }));
        says("session.created");
        const beats = setInterval(() => says("heartbeat"), 1000);
        options.signal.addEventListener("abort", () => clearInterval(beats));
        return opened;
      };
      const voice = controller.createVoiceController({
        connect: (options) => session.connectVoiceSession({
          ...options, schema: () => [], authority: { current: () => true, open: openSocket },
          startAudio: (audioOptions) => audio.startVoiceAudio({ ...audioOptions, Context: NativeContext, mediaDevices }),
        }),
      });

      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const sent = async (count) => {
        const until = blocks + count;
        const deadline = performance.now() + 2500;
        while (blocks < until) {
          if (performance.now() > deadline) throw new Error(`No microphone audio: ${voice.state().error}`);
          await wait(5);
        }
      };
      const systemHolds = (muted) => {
        Object.defineProperty(track, "muted", { configurable: true, value: muted });
        track.dispatchEvent(new Event(muted ? "mute" : "unmute"));
      };
      const unmute = () => voice.setMuted(false);
      const mute = () => voice.setMuted(true);
      const ways = {
        unmute: { close: mute, reopen: unmute },
        quickUnmute: { close: mute, closedMs: 5, reopen: unmute },
        hold: {
          close: () => { voice.setHold(true); mute(); },
          whileClosed: () => voice.setHold(false),
          reopen: unmute,
        },
        restart: {
          close: () => voice.interrupt("audio_stalled"),
          whileClosed: async () => { const started = voice.start(); await started; hearsMuted(); },
          reopen: unmute,
        },
        // The same track may bring another microphone's sound, as when a headset connects.
        switchMicrophone: {
          before: () => { slow.value = 0; quick.value = 1; },
          close: mute,
          whileClosed: () => { slow.value = 1; quick.value = 0; },
          reopen: unmute,
        },
        phoneCall: {
          close: mute,
          whileClosed: () => systemHolds(true),
          reopen: async () => {
            hearsMuted();
            unmute();
            await wait(600);
            hearsLive();
            systemHolds(false);
          },
        },
        pushToTalk: { close: () => voice.setMode("ptt"), reopen: () => voice.press("button") },
        pushAgain: { close: () => voice.release(), reopen: () => voice.press("button") },
      };
      const heardAfter = async ({ before, close, closedMs = 400, whileClosed, reopen }) => {
        before?.();
        await sent(3);
        close();
        hearsMuted();
        const count = blocks;
        await wait(closedMs / 2);
        await whileClosed?.();
        await wait(closedMs / 2);
        const sentWhileClosed = blocks - count;
        samples = [];
        hearsLive();
        await reopen();
        await sent(12);
        return { sentWhileClosed, lostMs: Math.round((samples[480] - LOWEST) / RISE * 1000) - 20 };
      };

      /** One slow moment, reported in the middle of a sentence and kept for later openings. */
      const afterSpike = async () => {
        await sent(3);
        stats.maximumLatency = 5000;
        mediaDevices.dispatchEvent(new Event("devicechange"));
        samples = [];
        await sent(12);
        const steps = samples.slice(1).map((sample, index) => Math.abs(sample - samples[index]));
        mute();
        hearsMuted();
        await wait(50);
        hearsLive();
        unmute();
        await sent(3);
        return { largestStep: Math.max(...steps), connection: voice.state().connection };
      };

      button.onclick = () => {
        globalThis.voiceTest = (async () => {
          voice.configure({ enabled: true, providerDeviceId: "test-device" });
          await voice.start();
          const heard = {};
          for (const [way, steps] of Object.entries(ways)) heard[way] = await heardAfter(steps);
          if (reported) voice.setMode("open");
          const spike = reported ? await afterSpike() : null;
          voice.stop();
          hearsMuted();
          const count = blocks;
          await wait(lateMs + 100);
          return { heard, spike, leaked: [...leaked], sentAfterStop: blocks - count };
        })().finally(voice.stop);
      };
    }, microphone);
    await page.getByRole("button", { name: "Start" }).click();
    const { heard, spike, leaked, sentAfterStop } = await page.evaluate(() => globalThis.voiceTest);
    if (process.env.VOICE_LOSS) (await import("node:fs")).appendFileSync(process.env.VOICE_LOSS, `${JSON.stringify({ ...microphone, heard, leaked })}\n`);
    expect(leaked).toEqual([]);
    expect(sentAfterStop).toBe(0);
    expect(Object.keys(heard)).toHaveLength(8);
    // A block left out would be a step of 0.004.
    expect(spike?.largestStep ?? 0).toBeLessThan(0.002);
    if (microphone.reported) expect(spike).toEqual({ connection: "live", largestStep: expect.any(Number) });
    for (const [way, { sentWhileClosed, lostMs }] of Object.entries(heard)) {
      expect(sentWhileClosed, way).toBe(0);
      expect(lostMs, way).toBeGreaterThanOrEqual(0);
      expect(lostMs, way).toBeLessThan(500);
    }
  });
}, 30_000);

// The recorder keeps the first second of a pause, and the page sends what is at
// most 0.4 s old. After a long pause all of that is too old.
it.each([
  { pauseMs: 300, sends: true }, { pauseMs: 1500, sends: false }, { pauseMs: 6000, sends: false },
])("goes on after a $pauseMs ms pause on Chromium's main thread", async ({ pauseMs, sends }) => {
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
      let oldestForwarded = 0;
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
              oldestForwarded = Math.max(oldestForwarded, context.currentTime - lastCapturedAt);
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
          result.resolve({ outcome, pendingFromPause, forwardedFromPause, oldestForwarded, trackStateBeforeStop, trackState: track.readyState });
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
      outcome: "recovered", trackStateBeforeStop: "live", trackState: "ended",
    });
    expect(result.pendingFromPause).toBeGreaterThan(3);
    expect(result.pendingFromPause).toBeLessThanOrEqual(25);
    if (sends) expect(result.forwardedFromPause).toBeGreaterThan(3);
    else expect(result.forwardedFromPause).toBe(0);
    // The audio clock may go on between the page's check and this one.
    expect(result.oldestForwarded).toBeLessThan(0.45);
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
    // It can free finished sounds a little after the first collection.
    await expect.poll(liveNodes, { timeout: 5000 }).toBeLessThanOrEqual(before);
  });
}, 20_000);
