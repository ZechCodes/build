// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { keepFresh } from "../../src/core/projectDetails/keepFresh.js";

const answered = { answered: true, error: null };
const away = { answered: false, error: null };
let fresh;

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  fresh?.dispose();
  vi.useRealTimers();
});

it("asks at once, then once a minute", async () => {
  const ask = vi.fn(async () => answered);
  fresh = keepFresh(ask);
  expect(ask).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(58_000);
  expect(ask).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(4000);
  expect(ask).toHaveBeenCalledTimes(2);
});

it("asks a device that was away as soon as it can answer", async () => {
  const ask = vi.fn().mockResolvedValueOnce(away).mockResolvedValue(answered);
  fresh = keepFresh(ask);
  await vi.advanceTimersByTimeAsync(2000);
  expect(ask).toHaveBeenCalledTimes(2);
});

it("leaves a device that refused alone for a while", async () => {
  const ask = vi.fn(async () => ({ answered: false, error: new Error("no") }));
  fresh = keepFresh(ask);
  await vi.advanceTimersByTimeAsync(12_000);
  expect(ask).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(4000);
  expect(ask).toHaveBeenCalledTimes(2);
});

it("asks again for what changed while a request was out", async () => {
  let finish;
  const ask = vi.fn(() => new Promise((resolve) => { finish = () => resolve(answered); }));
  fresh = keepFresh(ask);
  fresh.now();
  expect(ask).toHaveBeenCalledTimes(1);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(ask).toHaveBeenCalledTimes(2);
});

it("asks nothing once it is disposed or while the page is hidden", async () => {
  const ask = vi.fn(async () => answered);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  fresh = keepFresh(ask);
  await vi.advanceTimersByTimeAsync(4000);
  expect(ask).not.toHaveBeenCalled();
  visibility.mockRestore();
  fresh.dispose();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(ask).not.toHaveBeenCalled();
});
