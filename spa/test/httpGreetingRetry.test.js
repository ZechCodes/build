import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openHttpSession } from "../src/core/httpSession.js";
import { httpFailure } from "../src/core/httpEndpoint.js";
import { createHttpRoutes } from "../src/core/httpRoutes.js";

// A transient session.hello failure retries on the same opening. The bridge's
// hello replaces that session's producers, so a repeat is idempotent; failing
// the opening instead turns one slow reply into a fresh opening and stream.
const helloRoute = { method: "session.hello", operationId: "hello", verb: "POST", path: "/v1/session-greetings", pathParams: [], queryParams: [], body: "remaining" };
const greeting = { api_version: "3.24.0", capabilities: ["bridge.epoch"], bridge_epoch: "epoch", journal_incarnation: "journal", ack_confirm_methods: [] };
const opening = { session_id: "session", opening_generation: "opening", grant_expires_at: new Date(Date.now() + 30000).toISOString(), greeting,
  transport: { resource_manifest_version: 1, operation_ids: ["hello"], terminal: "webrtc", durable_events: false } };
const ok = { ok: true, result: greeting, bridge_epoch: "epoch" };
const refused = (code, retryable = false) => ({ error: code, error_code: code, retryable });

function openWith(request) {
  const endpoint = {
    identity: { deviceId: "device" }, open: vi.fn().mockResolvedValue(opening), close: vi.fn(), request,
    subscribe: vi.fn(async (_opening, listener) => {
      await listener({ event: "hello", data: { durable: false, recovery: "current_state_refresh", bridge_epoch: "epoch", opening_generation: "opening" } });
      return { binding: "stream", close: vi.fn() };
    }),
  };
  return openHttpSession({ endpoint, routes: createHttpRoutes({ version: 1, operations: [helloRoute], exclusions: [] }) }).then((session) => ({ session, endpoint }));
}

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it.each([
  ["busy", () => Promise.resolve(refused("busy"))],
  ["overloaded", () => Promise.resolve(refused("overloaded", true))],
  ["unavailable", () => Promise.resolve(refused("unavailable", true))],
  ["timeout", () => Promise.reject(httpFailure("timeout", true))],
])("retries a transient %s greeting on the same opening and joins every reader", async (_name, fail) => {
  let inFlight = 0; let overlapped = false;
  const request = vi.fn(async () => {
    inFlight += 1; overlapped ||= inFlight > 1;
    try { return await (request.mock.calls.length <= 2 ? fail() : ok); } finally { inFlight -= 1; }
  });
  const { session, endpoint } = await openWith(request);
  const first = session.rawCall("session.hello", {});
  const second = session.rawCall("session.hello", {});
  expect(first).toBe(second);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await first).toEqual(greeting);
  expect(request).toHaveBeenCalledTimes(3);
  expect(overlapped).toBe(false);
  expect(endpoint.close).not.toHaveBeenCalled();
});

const settle = (promise) => promise.then(() => null, (error) => error);

it("spends fast busy refusals inside one 12 s greeting budget, with growing jittered gaps", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const at = [];
  const request = vi.fn(async () => { at.push(performance.now()); return refused("busy"); });
  const { session } = await openWith(request);
  const outcome = settle(session.rawCall("session.hello", {}));
  await vi.advanceTimersByTimeAsync(12_000);
  expect(await outcome).toMatchObject({ error_code: "busy" });
  expect(Math.max(...at)).toBeLessThan(12_000);
  const gaps = at.slice(1).map((time, index) => time - at[index]);
  expect(request.mock.calls.length).toBeGreaterThan(2);
  for (let index = 1; index < gaps.length; index += 1) expect(gaps[index]).toBeGreaterThan(gaps[index - 1]);
  await vi.advanceTimersByTimeAsync(120_000);
  const asked = request.mock.calls.length;
  // A failed greeting is not remembered: the next reader asks again.
  request.mockResolvedValueOnce(ok);
  await expect(session.rawCall("session.hello", {})).resolves.toEqual(greeting);
  expect(request).toHaveBeenCalledTimes(asked + 1);
});

it.each([
  ["the default 12 s budget", {}, 12_000],
  ["a caller's shorter deadline", { timeoutMs: 3_000 }, 3_000],
])("ends a greeting the bridge never answers within %s", async (_name, options, budget) => {
  const request = vi.fn(() => new Promise(() => {}));
  const { session, endpoint } = await openWith(request);
  const outcome = settle(session.rawCall("session.hello", {}, options));
  let ended = null; void outcome.then((error) => { ended = { error, at: performance.now() }; });
  await vi.advanceTimersByTimeAsync(budget - 1);
  expect(ended).toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  expect(ended?.error).toMatchObject({ code: "timeout" });
  expect(request).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(request).toHaveBeenCalledOnce();
  expect(endpoint.close).not.toHaveBeenCalled();
});

it("does not retry a greeting whose caller set no deadline", async () => {
  const request = vi.fn(async () => refused("busy"));
  const { session } = await openWith(request);
  const outcome = settle(session.rawCall("session.hello", {}, { timeoutMs: null }));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await outcome).toMatchObject({ error_code: "busy" });
  expect(request).toHaveBeenCalledOnce();
});

it("stops a greeting episode the caller cancels, mid-request or mid-pause", async () => {
  for (const cancelAt of [100, 700]) {
    const request = vi.fn(async () => (performance.now() < 500 ? refused("busy") : new Promise(() => {})));
    const { session } = await openWith(request);
    const controller = new AbortController();
    const start = performance.now();
    const outcome = settle(session.rawCall("session.hello", {}, { signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(cancelAt);
    const asked = request.mock.calls.length;
    controller.abort(new DOMException("left", "AbortError"));
    await vi.advanceTimersByTimeAsync(0);
    expect(await outcome).toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(request).toHaveBeenCalledTimes(asked);
    expect(performance.now() - start).toBeGreaterThan(0);
    session.close();
  }
});

it.each([
  ["a permanent refusal", () => Promise.resolve(refused("invalid_params"))],
  ["revoked credentials", () => Promise.reject(httpFailure("authentication"))],
])("does not retry %s", async (_name, fail) => {
  const request = vi.fn(fail);
  const { session } = await openWith(request);
  const outcome = session.rawCall("session.hello", {}).then(() => null, (error) => error);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await outcome).toBeInstanceOf(Error);
  expect(request).toHaveBeenCalledOnce();
});

it("stops retrying the greeting once the opening closes", async () => {
  const request = vi.fn(async () => refused("busy"));
  const { session } = await openWith(request);
  const outcome = session.rawCall("session.hello", {}).then(() => null, (error) => error);
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledOnce();
  session.close();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await outcome).toMatchObject({ code: "scope_ended" });
  expect(request).toHaveBeenCalledOnce();
});
