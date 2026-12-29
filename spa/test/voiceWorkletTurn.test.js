import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

const source = readFileSync(new URL("../src/core/voiceAgent/worklet.js", import.meta.url), "utf8");
const AUDIO_QUANTUM = 128;
const NATIVE_RATE = 44_100;

function worklet() {
  const reports = [];
  let Playback;
  const sandbox = {
    sampleRate: NATIVE_RATE, currentFrame: 0,
    AudioWorkletProcessor: class { port = { postMessage: (message) => reports.push(message) }; },
    registerProcessor: (name, klass) => { if (name === "build-voice-playback") Playback = klass; },
  };
  runInNewContext(source, sandbox);
  const playback = new Playback();
  const command = (data) => playback.port.onmessage({ data: { generation: 0, ...data } });
  function play(id, turn, firstSample) {
    const buffer = new ArrayBuffer(1920);
    const pcm = new DataView(buffer);
    for (let i = 0; i < 960; i += 1) pcm.setInt16(2 * i, firstSample + i, true);
    command({ kind: "play", id, turn, buffer });
  }
  function render(quanta) {
    return Array.from({ length: quanta }, () => {
      const pcm = new Float32Array(AUDIO_QUANTUM);
      playback.process([], [[pcm]]);
      sandbox.currentFrame += AUDIO_QUANTUM;
      return pcm;
    });
  }
  play(0, 1, 1000);
  play(1, 2, 12_000);
  play(2, 2, 12_960);
  return { render, cut: (turn) => command({ kind: "cut_turn", turn }), reports };
}

it("preserves an in-flight turn's exact waveform and undelivered accounting when the previous turn is cut", () => {
  const interrupted = worklet();
  const control = worklet();
  // Turn 2 has already played 156 native frames. Its render report stays
  // queued until after the cut, as it can when the app's main thread pauses.
  expect(interrupted.render(15)).toEqual(control.render(15));
  interrupted.cut(1);
  interrupted.cut(1);
  expect(interrupted.render(32)).toEqual(control.render(32));
  const completion = ({ spans }) => spans.filter(({ id, complete }) => id >= 1 && complete);
  const spans = interrupted.reports.flatMap(completion);
  expect(spans).toEqual(control.reports.flatMap(completion));
  expect(spans.map(({ id }) => id)).toEqual([1, 2]);
});

it("discards the targeted queued turn without resetting the head turn's sample phase", () => {
  const interrupted = worklet();
  const control = worklet();
  expect(interrupted.render(8)).toEqual(control.render(8));
  interrupted.cut(2);
  expect(interrupted.render(5)).toEqual(control.render(5));
  const after = interrupted.render(32).flatMap((pcm) => Array.from(pcm));
  expect(Math.max(...after)).toBeLessThan(0.07);
  expect(after.at(-1)).toBe(0);
  expect(interrupted.reports.flatMap(({ spans }) => spans).some(({ id }) => id >= 1)).toBe(false);
});
