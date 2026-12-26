import { beforeEach, describe, expect, it, vi } from "vitest";

const QUANTUM = 128;
const BLOCK_SAMPLES = 960;
const BLOCK_MS = 40;
// How long one quantum lasts at the lowest rate, and a little more.
const QUANTUM_MS = 6;

let rate;
let Playback;
let player;
let posted;
let frame;
let output;

async function loadPlayer(nativeRate) {
  rate = nativeRate;
  vi.resetModules();
  vi.stubGlobal("sampleRate", rate);
  vi.stubGlobal("AudioWorkletProcessor", class { port = { postMessage: (message) => posted.push(message) }; });
  vi.stubGlobal("registerProcessor", (name, processor) => { if (name === "build-voice-playback") Playback = processor; });
  await import("../src/core/voiceAgent/worklet.js");
  posted = [];
  output = [];
  frame = 0;
  player = new Playback();
}

/** One full 40 ms block, every sample at the same level. */
function send(id, { samples = BLOCK_SAMPLES, generation = 0 } = {}) {
  player.port.onmessage({ data: { kind: "play", id, generation, buffer: new Int16Array(samples).fill(8_192).buffer } });
}

function cut(generation) {
  player.port.onmessage({ data: { kind: "cut", generation } });
}

const now = () => frame / rate * 1000;

/** Plays until `ms`, handing over each block of `arrivals` ([ms, id]) as it comes. */
function playUntil(ms, arrivals = []) {
  const waiting = [...arrivals];
  while (now() < ms) {
    while (waiting.length && waiting[0][0] <= now()) send(waiting.shift()[1]);
    vi.stubGlobal("currentFrame", frame);
    vi.stubGlobal("currentTime", frame / rate);
    const quantum = new Float32Array(QUANTUM);
    player.process([], [[quantum]]);
    output.push(...quantum);
    frame += QUANTUM;
  }
}

/** Every stretch of sound: when it starts and how long it lasts, in ms. */
function sounds() {
  const found = [];
  output.forEach((sample, index) => {
    if (!sample) return;
    if (!output[index - 1]) found.push({ start: index, frames: 0 });
    found.at(-1).frames += 1;
  });
  return found.map(({ start, frames }) => ({ start: start / rate * 1000, ms: frames / rate * 1000 }));
}

/** The frames each block was reported at, joined over every report. */
function reported() {
  const spans = new Map();
  for (const { spans: some = [] } of posted) {
    for (const { id, startFrame, endFrame, complete } of some) {
      const span = spans.get(id) ?? { startFrame, endFrame: startFrame };
      expect(startFrame, `block ${id} is reported in one piece`).toBe(span.endFrame);
      spans.set(id, { startFrame: span.startFrame, endFrame, complete });
    }
  }
  return spans;
}

const paced = (count, late = {}) => Array.from({ length: count }, (_, id) => [id * BLOCK_MS + (late[id] ?? 0), id]);

describe.each([24_000, 44_100, 48_000])("the voice player's reserve at %i Hz", (nativeRate) => {
  beforeEach(() => loadPlayer(nativeRate));

  it("starts a reply once three blocks are waiting", () => {
    playUntil(600, paced(10));

    const [sound, ...rest] = sounds();
    expect(rest).toEqual([]);
    expect(sound.start).toBeGreaterThanOrEqual(80);
    expect(sound.start).toBeLessThan(80 + QUANTUM_MS);
    expect(sound.ms).toBeCloseTo(400, 5);
  });

  it("plays on without a gap when blocks come up to 75 ms late", () => {
    playUntil(1_200, paced(20, { 4: 60, 5: 20, 9: 75, 10: 50, 11: 40, 15: 30 }));

    expect(sounds()).toHaveLength(1);
    expect(sounds()[0].ms).toBeCloseTo(800, 5);
  });

  it("fills the reserve again after running dry, so one pause is heard and not several", () => {
    // From the sixth block on, everything comes 150 ms late.
    const late = Object.fromEntries(Array.from({ length: 14 }, (_, index) => [index + 6, 150]));
    playUntil(1_600, paced(20, late));

    const heard = sounds();
    expect(heard).toHaveLength(2);
    expect(heard[0].ms).toBeCloseTo(240, 5);
    const resumed = 6 * BLOCK_MS + 150 + 2 * BLOCK_MS;
    expect(heard[1].start).toBeGreaterThanOrEqual(resumed);
    expect(heard[1].start).toBeLessThan(resumed + QUANTUM_MS);
    expect(heard[1].ms).toBeCloseTo(560, 5);
  });

  it.each([1, 2])("plays a sound of %i blocks after a brief wait", (count) => {
    playUntil(600, paced(count));

    const heard = sounds();
    expect(heard).toHaveLength(1);
    expect(heard[0].start).toBeLessThan(170);
    expect(heard[0].ms).toBeCloseTo(count * BLOCK_MS, 5);
  });

  it("waits anew for the reply after a short sound", () => {
    playUntil(500, [[0, 0]]);
    playUntil(1_000, [[500, 1], [540, 2], [580, 3], [620, 4]]);

    const heard = sounds();
    expect(heard).toHaveLength(2);
    expect(heard[1].start).toBeGreaterThanOrEqual(580);
    expect(heard[1].ms).toBeCloseTo(160, 5);
  });

  it("goes quiet at once on a cut, and lets nothing of the reserve into the next reply", () => {
    playUntil(200, paced(5));
    cut(1);
    const quietFrom = output.length;
    playUntil(400);
    expect(output.slice(quietFrom).every((sample) => sample === 0)).toBe(true);

    for (const id of [10, 11]) send(id, { generation: 1 });
    playUntil(420);
    expect(output.slice(quietFrom).every((sample) => sample === 0)).toBe(true);
    send(12, { generation: 1 });
    playUntil(600);

    expect(sounds()).toHaveLength(2);
    expect(sounds()[1].ms).toBeCloseTo(120, 5);
    expect([...reported().keys()].filter((id) => id >= 5)).toEqual([10, 11, 12]);
  });

  it("empties a reserve that was cut before it played", () => {
    send(0);
    send(1);
    playUntil(20);
    cut(1);
    playUntil(600);

    expect(sounds()).toEqual([]);
    expect(posted.flatMap(({ spans = [] }) => spans)).toEqual([]);
  });

  it("reports exactly the frames that were heard, and nothing while it waits", () => {
    const late = Object.fromEntries(Array.from({ length: 6 }, (_, index) => [index + 6, 200]));
    playUntil(1_200, paced(12, late));

    const spans = reported();
    expect([...spans.keys()]).toEqual(Array.from({ length: 12 }, (_, id) => id));
    for (const [id, { startFrame, endFrame, complete }] of spans) {
      expect(complete, `block ${id}`).toBe(true);
      expect(endFrame - startFrame).toBe(BLOCK_SAMPLES * rate / 24_000);
      expect(output.slice(startFrame, endFrame).every((sample) => sample !== 0)).toBe(true);
    }
    expect(output.filter((sample) => sample !== 0)).toHaveLength(12 * BLOCK_SAMPLES * rate / 24_000);
  });

  it("shows no playback level while it waits", () => {
    send(0);
    playUntil(60);
    expect(posted).toEqual([]);
    playUntil(400);
    expect(posted.at(-1)).toMatchObject({ level: 0, spans: [] });
  });

  it("takes the eleven blocks the page may send at once, from an empty player", () => {
    for (let id = 0; id < 11; id++) send(id);
    playUntil(600);

    expect(posted.some(({ kind }) => kind === "stalled")).toBe(false);
    expect(sounds()).toHaveLength(1);
    expect(sounds()[0].start).toBeLessThan(QUANTUM_MS);
    expect(sounds()[0].ms).toBeCloseTo(440, 5);
  });
});
