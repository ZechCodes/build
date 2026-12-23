// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createSnoozeClock } from "../src/core/snoozeClock.js";

const NOW = Date.parse("2026-09-24T12:00:00Z");
const HOUR = 3_600_000;
const endingIn = (ms) => ({ snooze: { until: new Date(NOW + ms).toISOString() } });
let ended;
let clock;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  ended = vi.fn();
  clock = createSnoozeClock(ended);
});
afterEach(() => {
  clock.dispose();
  vi.useRealTimers();
});

test("calls back once, at the earliest end", () => {
  clock.follow([endingIn(2 * HOUR), endingIn(HOUR), { snooze: { until: null } }, {}]);
  vi.advanceTimersByTime(HOUR - 1);
  expect(ended).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(ended).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(5 * HOUR);
  expect(ended).toHaveBeenCalledTimes(1);
});

test("an earlier end that is lifted no longer counts", () => {
  clock.follow([endingIn(HOUR)]);
  clock.follow([]);
  vi.advanceTimersByTime(2 * HOUR);
  expect(ended).not.toHaveBeenCalled();
});

test("waits past the longest timeout a browser takes", () => {
  const far = 40 * 24 * HOUR;
  clock.follow([endingIn(far)]);
  vi.advanceTimersByTime(far - 1);
  expect(ended).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(ended).toHaveBeenCalledTimes(1);
});

test.each([["visibilitychange", () => document], ["pageshow", () => window]])(
  "a page asleep past the end catches up on %s", (type, target) => {
    clock.follow([endingIn(HOUR)]);
    vi.setSystemTime(NOW + 3 * HOUR); // timers did not run while suspended
    target().dispatchEvent(new Event(type));
    expect(ended).toHaveBeenCalledTimes(1);
  });

test("waking before the end changes nothing, and a disposed clock stays quiet", () => {
  clock.follow([endingIn(HOUR)]);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(ended).not.toHaveBeenCalled();
  clock.dispose();
  vi.advanceTimersByTime(2 * HOUR);
  window.dispatchEvent(new Event("pageshow"));
  expect(ended).not.toHaveBeenCalled();
});
