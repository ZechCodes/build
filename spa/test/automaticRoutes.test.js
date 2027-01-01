import { afterEach, expect, it, vi } from "vitest";
import { raceAutomatic } from "../src/core/automaticRoutes.js";
import { createDeviceConnectionAttempts } from "../src/core/deviceConnectionAttempts.js";

const home = { kind: "http", source: "direct", key: "home" };
const office = { ...home, key: "office" };
const rtc = { kind: "webrtc", key: "webrtc" };
afterEach(() => vi.useRealTimers());

function run(routes, delays, current = () => true) {
  const parent = createDeviceConnectionAttempts().forDevice("dev");
  const started = [];
  const closed = [];
  const chosen = [];
  const aborted = [];
  const result = parent.connect((attempt) => raceAutomatic(routes, attempt, {
    current,
    choose: (route) => chosen.push(route.key),
    dial: async ({ key }, child, candidate) => {
      started.push(key);
      child.own(key, () => closed.push(key));
      candidate.signal.addEventListener("abort", () => aborted.push(key));
      if (delays[key] === "offline") throw new Error("offline");
      // Deliberately ignore cancellation before the final adoption guard.
      await new Promise((resolve) => setTimeout(resolve, delays[key]));
      candidate.commit();
      child.release(key);
      return key;
    },
  }));
  return { parent, result, started, closed, chosen, aborted };
}

it("commits the first verified route and cancels a stalled Direct without starting further routes", async () => {
  vi.useFakeTimers();
  const state = run([home, rtc, office], { home: 5000, webrtc: 30, office: 1 });
  await vi.advanceTimersByTimeAsync(99);
  expect(state.started).toEqual(["home"]);
  await vi.advanceTimersByTimeAsync(31);
  expect(await state.result).toBe("webrtc");
  expect(state.aborted).toEqual(["home"]);
  expect(state.closed).toEqual(["home"]);
  await vi.runAllTimersAsync();
  expect(state.chosen).toEqual(["webrtc"]);
  expect(state.started).toEqual(["home", "webrtc"]);
});

it("does not spend a relay login when Direct succeeds in the head start", async () => {
  vi.useFakeTimers();
  const state = run([home, rtc], { home: 20, webrtc: 10 });
  await vi.runAllTimersAsync();
  expect(await state.result).toBe("home");
  expect(state.started).toEqual(["home"]);
});

it("advances immediately after a failure even with only Direct offers", async () => {
  vi.useFakeTimers();
  const state = run([home, office], { home: "offline", office: 10 });
  await vi.advanceTimersByTimeAsync(10);
  expect(await state.result).toBe("office");
  expect(state.closed).toEqual(["home"]);
});

it("tears down every provisional opening when the device is retired", async () => {
  vi.useFakeTimers();
  const state = run([home, rtc, office], { home: 5000, webrtc: 5000, office: 1 });
  await vi.advanceTimersByTimeAsync(120);
  state.parent.cancel();
  await expect(state.result).rejects.toThrow("cancelled");
  await vi.runAllTimersAsync();
  expect(state.chosen).toEqual([]);
  expect(state.closed).toEqual(["home", "webrtc"]);
  expect(state.aborted).toEqual(["home", "webrtc"]);
});

it("will not adopt a late greeting after pairing or policy changes", async () => {
  vi.useFakeTimers();
  let current = true;
  const state = run([home, rtc], { home: 20, webrtc: 10 }, () => current);
  current = false;
  const failed = expect(state.result).rejects.toThrow();
  await vi.runAllTimersAsync();
  await failed;
  expect(state.chosen).toEqual([]);
  expect(state.started).toEqual(["home"]);
});

it("lets a second Direct address win while primary and WebRTC greetings are outstanding", async () => {
  vi.useFakeTimers();
  const state = run([home, rtc, office], { home: 5000, webrtc: 800, office: 15 });
  await vi.advanceTimersByTimeAsync(215);
  expect(await state.result).toBe("office");
  expect(state.closed).toEqual(["home", "webrtc"]);
  expect(state.aborted).toEqual(["home", "webrtc"]);
  await vi.runAllTimersAsync();
  expect(state.chosen).toEqual(["office"]);
});

it("times out and disposes a silent Direct route with no WebRTC permission", async () => {
  vi.useFakeTimers();
  const state = run([home], { home: 9000 });
  const failed = expect(state.result).rejects.toThrow("timed out");
  await vi.advanceTimersByTimeAsync(5000);
  await failed;
  expect(state.closed).toEqual(["home"]);
  expect(state.aborted).toEqual(["home"]);
  expect(state.started).toEqual(["home"]);
});
