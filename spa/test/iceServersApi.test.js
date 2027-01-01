import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchIceServers } from "../src/api.js";

const SERVERS = [
  {
    urls: ["turn:turn.cloudflare.com:3478?transport=udp"],
    username: "minted-username",
    credential: "minted-credential",
  },
];

let originalFetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("fetchIceServers", () => {
  it("names the HTTP refusal without retaining the response or credentials", async () => {
    const json = vi.fn();
    globalThis.fetch = vi.fn(async () => ({ ok: false, status: 401, json }));
    await expect(fetchIceServers()).rejects.toMatchObject({ message: "could not mint ICE servers", status: 401 });
    expect(json).not.toHaveBeenCalled();
  });

  it("posts to the authenticated ice-servers route and returns the array", async () => {
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      json: async () => ({ iceServers: SERVERS }),
    }));
    globalThis.fetch = fetchSpy;
    await expect(fetchIceServers("device/id")).resolves.toEqual(SERVERS);
    const [url, request] = fetchSpy.mock.calls[0];
    expect(url).toBe("/api/rtc/ice-servers?device_id=device%2Fid");
    expect(request.method).toBe("POST");
  });

  it("throws when the api refuses, so negotiation cannot proceed", async () => {
    globalThis.fetch = vi.fn(async () => ({ ok: false, status: 502 }));
    await expect(fetchIceServers()).rejects.toThrow();
  });
});

describe("negotiated TURN renewal", () => {
  it.each(["warning", "grace", "incomplete", "retry", "limit"])("retains the %s notice and grant for the scheduler", async decision => {
    const granted = ["warning", "grace", "incomplete"].includes(decision);
    const grant = {
      iceServers: granted ? SERVERS : [{ urls: ["stun:stun.example"] }],
      rtc_session_id: "session",
      ...(granted ? { turn_ttl_s: 600 } : {}),
      turn_notice: { decision, retry_at: null, reset_at: null },
    };
    const fetch = vi.fn(async () => ({ ok: true, json: async () => grant }));
    globalThis.fetch = fetch;
    await expect(fetchIceServers("device/id", { turnRenewal: true })).resolves.toEqual(grant);
    expect(fetch.mock.calls[0][0]).toBe("/api/rtc/ice-servers?device_id=device%2Fid&turn_renewal=1");
    await expect(fetchIceServers("device/id")).resolves.toEqual(grant.iceServers);
  });

  it("forwards cancellation and preserves an incomplete grant for validation", async () => {
    const { signal } = new AbortController();
    const body = { iceServers: SERVERS, turn_ttl_s: 600 };
    const fetch = vi.fn(async () => ({ ok: true, json: async () => body }));
    globalThis.fetch = fetch;
    await expect(fetchIceServers("device", { turnRenewal: true, signal })).resolves.toEqual(body);
    expect(fetch.mock.calls[0][1].signal).toBe(signal);
  });

  it("keeps a legacy response an array", async () => {
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ iceServers: SERVERS }) });
    await expect(fetchIceServers("device", { turnRenewal: true })).resolves.toEqual(SERVERS);
  });

  it.each([401, 403])("accepts only an explicit Build refusal for %i", async status => {
    for (const [marker, redirected, refused] of [["refused", false, true], ["refused", true, false], ["other", false, false], ["", false, false]]) {
      const headers = new Headers({ "X-Build-RTC-Access": marker });
      globalThis.fetch = async () => ({ ok: false, status, headers, redirected });
      await expect(fetchIceServers("device", { turnRenewal: true })).rejects.toMatchObject({ status, rtcAccessRefused: refused });
    }
  });

  it.each([401, 403])("retains sign-out status %i", async status => {
    globalThis.fetch = async () => ({ ok: false, status });
    await expect(fetchIceServers("device", { turnRenewal: true })).rejects.toMatchObject({ status });
  });
});
