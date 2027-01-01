// #1550: one failed opening renewal no longer ends a usable HTTPS opening.
// Transient refusals and slow replies retry, single-flight with jitter, inside
// the opening's existing deadline; permanent refusals still end it at once.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrowserHttpEndpoint } from "../src/core/httpBrowserEndpoint.js";

const origin = "https://bridge.example";
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const lifecycle = () => ({
  session_id: "session", opening_generation: "generation",
  grant_expires_at: new Date(Date.now() + 30_000).toISOString(), greeting: {},
});
const refusal = (code, status, retryable) => json({ error: code, error_code: code, retryable }, status);
const grant = () => ({
  identity: { origin, deviceId: "device" }, token: () => "device-token",
  expiresAt: () => Date.now() + 300_000, renew: vi.fn(), close: vi.fn(),
});
const hang = () => new Promise(() => {});

/** An endpoint whose renewals (PATCH) answer from `renewals` in order and
 *  whose other requests answer ok. Records when each PATCH started. */
async function openedEndpoint(renewals) {
  const patches = [];
  const fetchImpl = vi.fn(async (url, options) => {
    if (options.method === "POST" && url.endsWith("/v1/sessions")) return json(lifecycle());
    if (options.method === "PATCH") {
      patches.push(Date.now());
      const next = renewals.shift() || (() => json(lifecycle()));
      return next();
    }
    if (options.method === "DELETE") return new Response(null, { status: 204 });
    return json({ ok: true, result: {} });
  });
  const endpoint = createBrowserHttpEndpoint({ grant: grant(), fetchImpl });
  const lost = vi.fn();
  endpoint.onLost(lost);
  const opening = await endpoint.open("range");
  return { endpoint, lost, patches, opening };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("HTTPS opening renewal under transient failure", () => {
  it("spreads healthy renewals across the last second before the usual 20-second check", async () => {
    const { endpoint, patches } = await openedEndpoint([]);
    await vi.advanceTimersByTimeAsync(19_250);
    expect(patches).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(patches).toHaveLength(1);
    endpoint.close();
  });

  it("requires a live bearer for a new opening", async () => {
    const fetchImpl = vi.fn();
    const expired = { ...grant(), expiresAt: () => Date.now() - 1 };
    const endpoint = createBrowserHttpEndpoint({ grant: expired, fetchImpl });
    await expect(endpoint.open("range")).rejects.toMatchObject({ code: "scope_ended" });
    expect(fetchImpl).not.toHaveBeenCalled();
    endpoint.close();
  });

  it.each([
    ["503 unavailable", () => refusal("unavailable", 503, true), 2],
    ["429 overloaded", () => refusal("overloaded", 429, true), 2],
    ["a network failure", () => Promise.reject(new TypeError("Failed to fetch")), 2],
    // One five-second attempt deadline, then a retry inside the ten left.
    ["a slow reply", hang, 1],
  ])("keeps the opening through %s and renews before its deadline", async (_label, failure, failures) => {
    const { endpoint, lost, patches, opening } = await openedEndpoint(Array.from({ length: failures }, () => failure));
    await vi.advanceTimersByTimeAsync(29_000);
    expect(lost).not.toHaveBeenCalled();
    expect(patches).toHaveLength(failures + 1);
    // Past the original deadline the renewed opening still answers.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(lost).not.toHaveBeenCalled();
    await expect(endpoint.request(opening, { path: "/v1/health", method: "GET" }, {})).resolves.toMatchObject({ ok: true });
    endpoint.close();
  });

  it("ends the opening at once on a refused credential, without retrying", async () => {
    const { endpoint, lost, patches } = await openedEndpoint([() => refusal("invalid_credential", 401, false)]);
    await vi.advanceTimersByTimeAsync(21_000);
    expect(lost).toHaveBeenCalledOnce();
    expect(patches).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(patches).toHaveLength(1);
    endpoint.close();
  });

  it("ends the opening at once on a permanent refusal, without retrying", async () => {
    const { endpoint, lost, patches } = await openedEndpoint([() => refusal("forbidden_scope", 403, false)]);
    await vi.advanceTimersByTimeAsync(21_000);
    expect(lost).toHaveBeenCalledOnce();
    expect(lost.mock.calls[0][0]).toMatchObject({ code: "forbidden_scope", stage: "renewal" });
    expect(patches).toHaveLength(1);
    endpoint.close();
  });

  it("stops retrying at the server deadline and makes a bounded number of attempts", async () => {
    const always = Array.from({ length: 50 }, () => () => refusal("unavailable", 503, true));
    const { endpoint, lost, patches, opening } = await openedEndpoint(always);
    await vi.advanceTimersByTimeAsync(29_500);
    expect(lost).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(lost).toHaveBeenCalledOnce();
    expect(lost.mock.calls[0][0]).toMatchObject({ stage: "deadline" });
    const count = patches.length;
    expect(count).toBeGreaterThan(1);
    expect(count).toBeLessThanOrEqual(5);
    // Single flight: attempts never overlap and no attempt starts after the deadline.
    for (const at of patches) expect(at - patches[0]).toBeLessThan(10_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(patches).toHaveLength(count);
    await expect(endpoint.request(opening, { path: "/v1/health", method: "GET" }, {})).rejects.toThrow();
    endpoint.close();
  });

  it("never runs two renewals at once while one is slow", async () => {
    let inFlight = 0;
    let most = 0;
    const slow = () => {
      inFlight += 1; most = Math.max(most, inFlight);
      return new Promise((resolve) => setTimeout(() => { inFlight -= 1; resolve(refusal("unavailable", 503, true)); }, 3_000));
    };
    const { endpoint } = await openedEndpoint([slow, slow, slow]);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(most).toBe(1);
    endpoint.close();
  });
});
