import { afterEach, expect, it, vi } from "vitest";
import { automaticPlan, raceAutomatic } from "../src/core/automaticRoutes.js";
import { createDeviceConnectionAttempts } from "../src/core/deviceConnectionAttempts.js";

const home = { kind: "http", source: "direct", key: "home" };
const office = { ...home, key: "office" };
const tunnel = { kind: "http", source: "hosted", key: "tunnel" };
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
    prepare: async () => "verified",
    choose: (route) => chosen.push(route.key),
    dial: async ({ key }, child, candidate) => {
      started.push(key);
      child.own(key, () => closed.push(key));
      candidate.signal.addEventListener("abort", () => aborted.push(key));
      if (delays[key] === "offline") throw new Error("offline");
      // Deliberately ignore cancellation before the final adoption guard.
      await new Promise((resolve) => setTimeout(resolve, Math.abs(delays[key])));
      if (delays[key] < 0) throw new Error("refused");
      await candidate.prepare?.();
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

it("uses history only to rank Direct addresses within their group", () => {
  for (const hint of [rtc, tunnel, home, office, undefined]) {
    const plan = automaticPlan([home, tunnel, office], rtc, hint);
    const direct = hint === office ? [office, home] : [home, office];
    expect(plan.automaticRoutes).toEqual([...direct, tunnel, rtc]);
  }
});

it("holds a ready fallback only until 1500 ms from tunnel launch, even after a Direct head start", async () => {
  vi.useFakeTimers();
  const state = run([home, tunnel, rtc], { home: 4000, tunnel: 3000, webrtc: 270 });
  await vi.advanceTimersByTimeAsync(199);
  expect(state.started).toEqual(["home", "tunnel"]);
  await vi.advanceTimersByTimeAsync(1400);
  expect(state.started).toEqual(["home", "tunnel", "webrtc"]);
  expect(state.chosen).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(await state.result).toBe("webrtc");
  expect(state.aborted).toEqual(["home", "tunnel"]);
  await vi.runAllTimersAsync();
  expect(state.chosen).toEqual(["webrtc"]);
});

it("immediately releases a verified fallback if the tunnel fails during the wait", async () => {
  vi.useFakeTimers();
  const state = run([tunnel, rtc], { tunnel: -540, webrtc: 270 });
  await vi.advanceTimersByTimeAsync(539);
  expect(state.chosen).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(state.chosen).toEqual(["webrtc"]);
  expect(await state.result).toBe("webrtc");
  expect(vi.getTimerCount()).toBe(0);
});

it("does not delay WebRTC after immediate tunnel refusal", async () => {
  vi.useFakeTimers();
  const state = run([tunnel, rtc], { tunnel: "offline", webrtc: 10 });
  await vi.advanceTimersByTimeAsync(10);
  expect(state.chosen).toEqual(["webrtc"]);
  expect(await state.result).toBe("webrtc");
});

it("cancels both candidates when retired while the verified WebRTC fallback waits", async () => {
  vi.useFakeTimers();
  const state = run([tunnel, rtc], { tunnel: 800, webrtc: 270 });
  await vi.advanceTimersByTimeAsync(370);
  state.parent.cancel();
  await expect(state.result).rejects.toThrow("cancelled");
  await vi.runAllTimersAsync();
  expect(state.chosen).toEqual([]);
  expect(state.aborted).toEqual(["tunnel", "webrtc"]);
});
