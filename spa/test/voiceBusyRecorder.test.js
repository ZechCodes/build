import { beforeEach, expect, it, vi } from "vitest";

const RATE = 24_000;
const QUANTUM = 128;
const BLOCK_SECONDS = 0.04;

let recorder, posted, frame;

beforeEach(async () => {
  let Recorder;
  vi.resetModules();
  vi.stubGlobal("sampleRate", RATE);
  vi.stubGlobal("currentTime", 0);
  vi.stubGlobal("AudioWorkletProcessor", class { port = { postMessage: (message) => posted.push(message) }; });
  vi.stubGlobal("registerProcessor", (name, processor) => { if (name === "build-voice-capture") Recorder = processor; });
  await import("../src/core/voiceAgent/worklet.js");
  [posted, frame] = [[], 0];
  recorder = new Recorder();
  gate(true, 1);
});

function gate(enabled, generation) {
  recorder.port.onmessage({ data: { kind: "gate", enabled, generation, wait: 0 } });
}

/** The microphone goes on for so long. A page that is free takes each block at once. */
function record(seconds, { busy }) {
  const end = frame + seconds * RATE;
  for (; frame < end; frame += QUANTUM) {
    vi.stubGlobal("currentTime", frame / RATE);
    const before = posted.length;
    recorder.process([[new Float32Array(QUANTUM).fill(0.5)]]);
    if (!busy) posted.slice(before).forEach(giveBack);
  }
}

const giveBack = ({ buffer }) => recorder.port.onmessage({ data: { kind: "recycle", buffer } });

it("holds all sound for a page that is busy for a second", () => {
  record(1, { busy: true });
  const ends = posted.map(({ capturedAt }) => capturedAt);
  expect(ends).toHaveLength(25);
  ends.slice(1).forEach((end, index) => expect(Math.abs(end - ends[index] - BLOCK_SECONDS)).toBeLessThan(0.006));
});

it.each([1.5, 3, 6, 30])("holds one second for a page that is busy for %d s, and goes on after it", (seconds) => {
  record(1, { busy: false });
  posted.length = 0;
  record(seconds, { busy: true });
  expect(posted).toHaveLength(25);
  posted.splice(0).forEach(giveBack);
  const returned = frame / RATE;
  record(1, { busy: false });
  expect(posted.length).toBeGreaterThanOrEqual(24);
  expect(posted.length).toBeLessThanOrEqual(25);
  // All of the first block was recorded after the page came back.
  expect(posted[0].capturedAt).toBeGreaterThanOrEqual(returned + BLOCK_SECONDS - QUANTUM / RATE);
});

it("stays closed when the page closed the microphone as it came back", () => {
  record(3, { busy: true });
  gate(false, 2);
  posted.splice(0).forEach(giveBack);
  record(1, { busy: false });
  expect(posted).toEqual([]);
});
