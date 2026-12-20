import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { COLD_REVIEW_RETRY_DELAYS_MS, readReviewUntilHeld } from "../src/core/coldReviewRead.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("retries a failed cold read a bounded number of times", async () => {
  const refresh = vi.fn(async () => false);
  const reader = readReviewUntilHeld({ refresh, needsReview: async () => true });
  await vi.runAllTimersAsync();
  expect(refresh).toHaveBeenCalledTimes(1 + COLD_REVIEW_RETRY_DELAYS_MS.length);
  reader.dispose();
});

it("leaves a failed read alone when a saved review is already on screen", async () => {
  const refresh = vi.fn(async () => false);
  readReviewUntilHeld({ refresh, needsReview: async () => false });
  await vi.runAllTimersAsync();
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("stops retrying once the page closes, even while a read is out", async () => {
  let fail;
  const refresh = vi.fn(() => new Promise((resolve) => { fail = () => resolve(false); }));
  const reader = readReviewUntilHeld({ refresh, needsReview: async () => true });
  reader.dispose();
  fail();
  await vi.runAllTimersAsync();
  expect(refresh).toHaveBeenCalledTimes(1);
});
