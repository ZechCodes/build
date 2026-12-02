import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openLayoutSession } from "./browser/layoutHarness.mjs";
import warmLayoutHarness from "./setup/warmLayoutHarness.js";

vi.mock("./browser/layoutHarness.mjs", () => ({ openLayoutSession: vi.fn() }));

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("closes an open session when the warmup page hangs", async () => {
  const session = { withPage: vi.fn(() => new Promise(() => {})), close: vi.fn() };
  openLayoutSession.mockResolvedValue(session);

  const failed = expect(warmLayoutHarness()).rejects.toThrow("the layout harness did not start");
  await vi.advanceTimersByTimeAsync(120_000);
  await failed;

  expect(session.withPage).toHaveBeenCalledOnce();
  expect(session.close).toHaveBeenCalledOnce();
});

it("closes a session that finishes opening after warmup timed out", async () => {
  const session = { withPage: vi.fn(), close: vi.fn() };
  const opening = Promise.withResolvers();
  openLayoutSession.mockReturnValue(opening.promise);

  const failed = expect(warmLayoutHarness()).rejects.toThrow("the layout harness did not start");
  await vi.advanceTimersByTimeAsync(120_000);
  await failed;
  opening.resolve(session);
  await vi.advanceTimersByTimeAsync(0);

  expect(session.close).toHaveBeenCalledOnce();
  expect(session.withPage).not.toHaveBeenCalled();
});
