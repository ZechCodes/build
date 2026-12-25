import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { watchScreen } from "../src/core/voiceAgent/screenWatch.js";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const settled = () => vi.advanceTimersByTimeAsync(0);

/** A screen with one thing open, whose name a test hands over when it likes. */
function fixture({ facts = (place) => ({ project: { name: place } }) } = {}) {
  const ended = new AbortController();
  const watchers = new Set();
  let place = "Garden";
  let settingsChanged;
  const reads = [];
  const shown = [];
  const read = vi.fn(() => { const reply = Promise.withResolvers(); reads.push(reply); return reply.promise; });
  const check = watchScreen({
    context: { place: () => place, watch: (watcher) => { watchers.add(watcher); return () => watchers.delete(watcher); } },
    signal: ended.signal, read, show: (value) => shown.push(value),
    watchSettings: (changed) => { settingsChanged = changed; return () => { settingsChanged = null; }; },
  });
  return { ended, shown, read, check, watchers, settings: () => settingsChanged,
    answer: async (value = facts(place)) => { reads.shift().resolve(value); await settled(); },
    fail: async () => { reads.shift().reject(new Error("no")); await settled(); },
    open: (next) => { place = next; for (const tell of watchers) tell("moved"); },
    touch: (change) => { for (const tell of watchers) tell(change); } };
}

it("tells what is open as soon as it is known, and once", async () => {
  const f = fixture();
  expect(f.shown).toEqual([]);
  await f.answer();
  f.check();
  await f.answer();
  f.touch("moved");
  await f.answer();
  expect(f.shown).toEqual([{ project: { name: "Garden" } }]);
});

it("withdraws what was open before anything new is known", async () => {
  const f = fixture();
  await f.answer();
  f.open("Shed");
  expect(f.shown.at(-1)).toBeNull();
  await f.answer();
  expect(f.shown).toEqual([{ project: { name: "Garden" } }, null, { project: { name: "Shed" } }]);
});

it("never tells what was open when the screen moved while it was being read", async () => {
  const f = fixture();
  f.open("Shed");
  await f.answer({ project: { name: "Garden" } });
  expect(f.shown).toEqual([]);
  await f.answer();
  expect(f.shown).toEqual([{ project: { name: "Shed" } }]);
});

it("reads the feed's changes at most once a second", async () => {
  const f = fixture();
  await f.answer();
  for (let count = 0; count < 20; count += 1) f.touch("feed");
  expect(f.read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.read).toHaveBeenCalledTimes(2);
  await f.answer({ project: { name: "Garden, renamed" } });
  expect(f.shown.at(-1)).toEqual({ project: { name: "Garden, renamed" } });
});

it("withdraws it when it may no longer be looked up, or cannot be read", async () => {
  const f = fixture();
  await f.answer();
  f.settings()();
  await f.answer(null);
  expect(f.shown.at(-1)).toBeNull();
  f.check();
  await f.answer();
  f.check();
  await f.fail();
  expect(f.shown).toEqual([{ project: { name: "Garden" } }, null, { project: { name: "Garden" } }, null]);
});

it("stops with the session, whatever it was doing", async () => {
  const f = fixture();
  f.touch("feed");
  f.ended.abort();
  await f.answer();
  await vi.advanceTimersByTimeAsync(5_000);
  expect([f.shown, f.read.mock.calls.length, f.watchers.size, f.settings()]).toEqual([[], 1, 0, null]);
});
