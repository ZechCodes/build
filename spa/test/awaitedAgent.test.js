import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AWAITED_AGENT_MS, createAwaitedAgent } from "../src/core/awaitedAgent.js";

const listed = (...ids) => ids.map((id) => ({ id }));
const read = (roster, shown = roster) => ({ roster: listed(...roster), shown: listed(...shown) });
let heard;
let awaited;

beforeEach(() => {
  vi.useFakeTimers();
  heard = { onMissing: vi.fn(), onExpired: vi.fn() };
  awaited = createAwaitedAgent(heard);
});
afterEach(() => vi.useRealTimers());

it("holds the selection until the roster names the agent", () => {
  awaited.expect("new", listed("old"));
  expect(awaited.holds(read(["old"]))).toBe(true);
  expect(awaited.holds(read(["old"]))).toBe(true);
  expect(awaited.holds(read(["old", "new"]))).toBe(false);
  // Named once, then gone: removed, not late.
  expect(awaited.holds(read(["old"]))).toBe(false);
  vi.advanceTimersByTime(AWAITED_AGENT_MS);
  expect(heard.onMissing).toHaveBeenCalledTimes(1);
  expect(heard.onExpired).not.toHaveBeenCalled();
});

it("waits for nothing when the roster already names the agent or none is chosen", () => {
  awaited.expect("old", listed("old"));
  expect(awaited.holds(read([]))).toBe(false);
  awaited.expect(null, listed("old"));
  expect(awaited.holds(read(["old"]))).toBe(false);
});

it("goes on waiting after a pending change stops showing the agent", () => {
  awaited.expect("new", listed("old"));
  expect(awaited.holds(read(["old"], ["old", "new"]))).toBe(false);
  expect(heard.onMissing).not.toHaveBeenCalled();
  expect(awaited.holds(read(["old"]))).toBe(true);
});

it("gives up after the wait, once", () => {
  awaited.expect("new", []);
  awaited.holds(read(["old"]));
  vi.advanceTimersByTime(AWAITED_AGENT_MS);
  expect(heard.onExpired).toHaveBeenCalledTimes(1);
  expect(awaited.holds(read(["old"]))).toBe(false);
});

it.each([["another choice", () => awaited.expect(null, [])], ["the rail going away", () => awaited.stop()]])("ends the wait on %s", (_name, end) => {
  awaited.expect("new", []);
  awaited.holds(read(["old"]));
  end();
  vi.advanceTimersByTime(AWAITED_AGENT_MS);
  expect(heard.onExpired).not.toHaveBeenCalled();
  expect(awaited.holds(read(["old"]))).toBe(false);
});
