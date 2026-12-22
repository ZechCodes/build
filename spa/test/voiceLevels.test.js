import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keepLevels, levelsOf, loudness, summarizeLevels, watchLevels } from "../src/core/voiceLevels.js";

describe("voice levels", () => {
  it("reads silence as nothing and never passes full", () => {
    expect(loudness(new Uint8Array(8).fill(128))).toBe(0);
    expect(loudness(new Uint8Array(8).fill(255))).toBe(1);
  });

  it("keeps the loudest moment of each part when it shortens a recording", () => {
    expect(summarizeLevels([0, 0.9, 0.1, 0.2, 0, 0.5], 3)).toEqual([0.9, 0.2, 0.5]);
    expect(summarizeLevels([0.3], 3)).toEqual([0.3]);
  });

  it("remembers a recording's shape by its file", () => {
    const file = new File(["x"], "a.webm");
    expect(levelsOf(file)).toEqual([]);
    keepLevels(file, [0.4]);
    expect(levelsOf(file)).toEqual([0.4]);
  });

  describe("watching a stream", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("measures until it is let go, then closes the audio context", () => {
      const source = { connect: vi.fn(), disconnect: vi.fn() };
      const close = vi.fn(async () => {});
      class Context {
        createAnalyser() { return { getByteTimeDomainData: (samples) => samples.fill(128) }; }
        createMediaStreamSource() { return source; }
        close() { return close(); }
      }
      const onLevel = vi.fn();
      const stop = watchLevels({}, onLevel, Context);
      vi.advanceTimersByTime(200);
      const heard = onLevel.mock.calls.length;
      expect(heard).toBeGreaterThan(0);
      stop();
      vi.advanceTimersByTime(200);
      expect(onLevel).toHaveBeenCalledTimes(heard);
      expect(source.disconnect).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
    });

    it("records without a waveform where audio cannot be measured", () => {
      expect(() => watchLevels({}, vi.fn(), undefined)()).not.toThrow();
    });
  });
});
