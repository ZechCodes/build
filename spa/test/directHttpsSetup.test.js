import { expect, test, vi } from "vitest";
import { directHttpsSetup } from "../src/directHttpsSetup.js";

const { call, device, connections } = vi.hoisted(() => ({
  connections: { setup: true }, call: vi.fn(), device: {id:"id", transport_public_key_b64:"key", pairing_generation:"ab".repeat(32)},
}));
vi.mock("../src/appState.js", () => ({App:{accountEpoch:1, devices:[device]}}));
vi.mock("../src/core/deviceContexts.js", () => ({knownDeviceContext: () => ({ call, adapter: { capabilities: { connections } } })}));
vi.mock("@build/secure-transport", () => ({
  authorizeConnectionSetup: async ({approve}) => {
    await approve("digest");
    return {sealed:"envelope",open: (s) => s === "reply" || s, dispose() {}};
  },
}));

test("each operation gets its own approval and the issuer never receives the origin", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({token:"token",challenge_id:"id"})));
  try {
    for (const nonce of ["one","two"]) {
      call.mockResolvedValueOnce({nonce}).mockResolvedValueOnce({pending:true}).mockResolvedValueOnce({sealed:"reply"});
      expect(await directHttpsSetup("id",{action:"test",origin:"https://home.example"})).toBe(true);
      expect(call).toHaveBeenLastCalledWith("connections.setup", {phase:"poll",nonce}, expect.anything());
      const [url, args] = fetch.mock.calls.at(-1);
      expect(url).toBe("/api/devices/id/connection-setup");
      expect(JSON.parse(args.body)).toEqual({pairing_generation:device.pairing_generation,digest:"digest"});
      expect(args.redirect).toBe("error");
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("checks live support even with a previously supported device", async () => {
  call.mockReset();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  try {
    connections.setup = false;
    await expect(directHttpsSetup("id", { action: "list" })).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
    connections.setup = true;
    call.mockImplementationOnce(async () => {
      connections.setup = false;
      return { nonce: "old" };
    });
    await expect(directHttpsSetup("id", { action: "list" })).rejects.toThrow();
    expect(call).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    connections.setup = true;
    vi.unstubAllGlobals();
  }
});

test.each([true, false])("checks this browser only after a successful signed probe (%s)", async (reachable) => {
  const origin = "https://desk.example:9443";
  const probe = "82e35fa5-cf3b-40ba-93e4-9a3d764435f1";
  const images = [];
  vi.stubGlobal("Image", class {
    set src(url) {
      if (!url) return;
      images.push({ url, cors: this.crossOrigin, referrer: this.referrerPolicy });
      queueMicrotask(() => reachable ? this.onload() : this.onerror());
    }
  });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({token:"token",challenge_id:"id"})));
  try {
    const run = (reply) => {
      call.mockResolvedValueOnce({nonce:"n"}).mockResolvedValueOnce({sealed:reply});
      return directHttpsSetup("id", { action:"test", diagnostics:true, origin });
    };
    expect(await run({ok:false, probe})).toMatchObject({ok:false});
    expect(images).toHaveLength(0);
    expect(await run({ok:true, probe})).toEqual({ok:true, browser:reachable});
    expect(images).toEqual([{url:origin + "/.well-known/build-bridge/check/" + probe, cors:"anonymous", referrer:"no-referrer"}]);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("a refused owner check is actionable and never submitted", async () => {
  call.mockReset().mockResolvedValueOnce({nonce:"n"});
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, {status:403})));
  try {
    await expect(directHttpsSetup("id", {action:"list"})).rejects.toMatchObject({code:"ownership"});
    expect(call).toHaveBeenCalledOnce();
  } finally { vi.unstubAllGlobals(); }
});

test("a slow certificate request is followed with fresh approvals until the bridge finishes", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({token:"token",challenge_id:"id"})));
  const replies = (...list) => {
    call.mockReset();
    for (const sealed of list) call.mockResolvedValueOnce({nonce:"n"}).mockResolvedValueOnce({sealed});
  };
  const pending = {reason:"tailscale_pending"};
  const waiting = {revision:1, tailscale:pending};
  const request = {action:"tailscale", revision:1};
  const run = async () => {
    const result = directHttpsSetup("id", request);
    await vi.runAllTimersAsync();
    return result;
  };
  try {
    const finished = {revision:2, tailscale:{origin:"https://desk.example:9443"}};
    replies(pending, waiting, finished);
    expect(await run()).toBe(finished);
    expect(fetch).toHaveBeenCalledTimes(3);

    replies(pending, {revision:1, tailscale:{reason:"tailscale_permission"}});
    expect(await run()).toEqual({reason:"tailscale_permission"});

    // A failure on the first answer needs no follow-up.
    replies({reason:"tailscale_https"});
    expect(await run()).toEqual({reason:"tailscale_https"});
    expect(call).toHaveBeenCalledTimes(2);

    // Stop asking eventually. The bridge may still finish on its own.
    replies(pending, ...Array(100).fill(waiting));
    expect(await run()).toEqual(pending);
    expect(call.mock.calls.length).toBeLessThan(100);

    // Closing the editor stops asking at once.
    replies(pending, ...Array(100).fill(waiting));
    const controller = new AbortController();
    const closed = directHttpsSetup("id", request, {signal:controller.signal});
    const stopped = expect(closed).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(1000);
    controller.abort();
    await vi.runAllTimersAsync();
    await stopped;
    expect(call).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
