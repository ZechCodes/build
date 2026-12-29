import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrowserHttpEndpoint } from "../src/core/httpBrowserEndpoint.js";
import services from "../../fixtures/api/voice/services.json";
import voiceTools from "../../fixtures/api/voice/tools.json";
import startingMap from "../../fixtures/api/voice/starting-map.json";
import { openVoiceWebSocket } from "../src/core/voiceAgent/wss.js";

vi.mock("../src/core/voiceAgent/wss.js", () => ({
  openVoiceWebSocket: vi.fn(async ({ issueTicket, signal }) => {
    const token = await issueTicket(signal);
    return { token };
  }),
}));

beforeEach(() => vi.stubGlobal("navigator", { userAgent: "Chrome/145.0" }));
afterEach(() => vi.unstubAllGlobals());

const origin = "https://bridge.example";
const token = "A".repeat(43);
const descriptor = { version: 1, protocol: "build.voice.v1" };
const enabled = { session_id: "session", opening_generation: "generation", greeting: {
  bridge_epoch: "epoch", capabilities: ["voice.duplex.v1"], voice: { adapter: "edgeinstant", model: "EdgeIn-Omni-2B-INT8" },
}, transport: { voice_websocket: descriptor } };
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });

function setup({ held = enabled, response = {} } = {}) {
  vi.mocked(openVoiceWebSocket).mockClear();
  const now = Date.now();
  const grant = { identity: { origin, deviceId: "beast" }, token: () => "bearer", expiresAt: () => now + 120000, close: vi.fn() };
  const fetchImpl = vi.fn().mockResolvedValueOnce(json({ ...held, grant_expires_at: new Date(now + 30000).toISOString() }))
    .mockResolvedValueOnce(json({ ticket: token, expires_at: new Date(now + 15000).toISOString(), opening_generation: "generation", ...response }, 201))
    .mockImplementation(async () => new Response(null, { status: 204 }));
  const createWebSocket = vi.fn();
  const endpoint = createBrowserHttpEndpoint({
    grant, fetchImpl, createWebSocket, now: () => now, callerOrigin: "https://dev.example",
  });
  return { endpoint, fetchImpl, createWebSocket };
}

const voiceOptions = () => ({ deviceId: "beast", signal: new AbortController().signal });

describe("HTTPS voice endpoint", () => {
  it.each([[true, true, true], [true, false, false], [false, true, false]])(
    "sends private logging only for a supported opt-in (capability %s, opt-in %s)", async (capable, localDebug, sent) => {
      const offered = services.greetings.opening_with_legacy;
      const held = { session_id: "session", ...offered, opening_generation: "generation",
        greeting: { ...offered.greeting,
          capabilities: [...offered.greeting.capabilities, ...(capable ? ["voice.debug.v1"] : [])] } };
      const { endpoint, fetchImpl } = setup({ held });
      const opening = await endpoint.open("range");
      const { service_id: serviceId, binding } = services.start.ticket;
      await endpoint.openVoice(opening, { ...voiceOptions(), selection: { serviceId, binding }, localDebug });
      expect(JSON.parse(fetchImpl.mock.calls[1][1].body)).toEqual({
        opening_generation: "generation", service_id: serviceId, binding, ...(sent && { local_debug: true }),
      });
      expect(vi.mocked(openVoiceWebSocket).mock.lastCall[0].localDebug === true).toBe(sent);
      await endpoint.close();
    },
  );

  it("admits a Build service by binding and leaves its optional app traffic disabled", async () => {
    const offered = services.greetings.opening_with_legacy;
    const held = { session_id: "session", ...offered, opening_generation: "generation",
      greeting: { ...offered.greeting,
        capabilities: offered.greeting.capabilities.filter((name) => name !== "voice.service_options.v1") } };
    const { endpoint, fetchImpl } = setup({ held });
    const opening = await endpoint.open("range");
    const { service_id: serviceId, binding } = services.start.ticket;
    await endpoint.openVoice(opening, { ...voiceOptions(), selection: { serviceId, binding, adapter: "build" },
      tools: voiceTools.definitions, startingMap });
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body)).toEqual({ opening_generation: "generation", service_id: serviceId, binding });
    expect(vi.mocked(openVoiceWebSocket).mock.lastCall[0]).toMatchObject({
      controls: true, clock: true, announcements: false, notices: false, tools: undefined, startingMap: undefined,
    });
    await endpoint.close();
  });

  it("uses a separate ticket on the held Opening and closes voice when it ends", async () => {
    const { endpoint, fetchImpl, createWebSocket } = setup();
    const held = await endpoint.open("range");
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(endpoint.voiceCurrent(held)).toBe(true);
    expect(await endpoint.openVoice(held, { ...voiceOptions(), takeover: null })).toEqual({ token });
    expect(fetchImpl.mock.calls[1]).toEqual([`${origin}/v1/voice-tickets`, expect.objectContaining({
      method: "POST", credentials: "omit", redirect: "error", cache: "no-store",
      headers: expect.objectContaining({ Authorization: "Bearer bearer", "X-Build-Session": "session" }),
      body: '{"opening_generation":"generation"}',
    })]);
    const [adapter] = vi.mocked(openVoiceWebSocket).mock.calls[0];
    expect(adapter).toMatchObject({ url: "wss://bridge.example/v1/voice", createWebSocket });
    await endpoint.close();
    expect(adapter.signal.aborted).toBe(true);
  });

  it.each([true, false])("sends tool definitions only when the held Opening advertises them: %s", async (tools) => {
    const greeting = { ...enabled.greeting, capabilities: [...enabled.greeting.capabilities, ...(tools ? ["voice.tools.v1"] : [])] };
    const { endpoint, fetchImpl } = setup({ held: { ...enabled, greeting } });
    const held = await endpoint.open("range");
    await endpoint.openVoice(held, { ...voiceOptions(), tools: voiceTools.definitions });
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body)).toEqual({
      opening_generation: "generation", ...(tools && { tools: voiceTools.definitions }),
    });
    expect(vi.mocked(openVoiceWebSocket).mock.calls[0][0].tools).toEqual(tools ? voiceTools.definitions : undefined);
    await endpoint.close();
  });

  it.each([
    { response: { opening_generation: "another" } },
    { response: { expires_at: "2000-01-01T00:00:00Z" } },
    { response: { ticket: "terminal-shaped.invalid" } },
  ])("rejects an invalid voice ticket before socket creation", async (changes) => {
    const { endpoint, createWebSocket } = setup(changes);
    const held = await endpoint.open("range");
    await expect(endpoint.openVoice(held, voiceOptions())).rejects.toMatchObject({ code: "protocol" });
    expect(createWebSocket).not.toHaveBeenCalled();
    await endpoint.close();
  });

  it("offers takeover only from the verified ticket response and sends it on deliberate retry", async () => {
    const { endpoint, fetchImpl } = setup();
    const held = await endpoint.open("range");
    const takeover = "Q".repeat(43);
    fetchImpl.mockReset().mockResolvedValueOnce(json({
      error_code: "takeover_available", takeover, opening_generation: "generation",
      expires_at: new Date(Date.now() + 15000).toISOString(),
    }, 409)).mockResolvedValueOnce(json({
      ticket: token, opening_generation: "generation", expires_at: new Date(Date.now() + 15000).toISOString(),
    }, 201)).mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(endpoint.openVoice(held, voiceOptions())).rejects.toMatchObject({ code: "takeover_available", takeover });
    expect(fetchImpl.mock.calls[0][1].body).toBe('{"opening_generation":"generation"}');
    expect(await endpoint.openVoice(held, { ...voiceOptions(), takeover })).toEqual({ token });
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body)).toEqual({ opening_generation: "generation", takeover });
    await endpoint.close();
  });

  it.each([
    [{ error_code: "busy" }, "busy"],
    [{ error_code: "takeover_stale" }, "takeover_stale"],
    [{ error_code: "takeover_available", takeover: token, opening_generation: "other" }, "protocol"],
  ])("keeps a conflict without a valid takeover choice from authorizing one", async (response, code) => {
    const { endpoint, fetchImpl, createWebSocket } = setup();
    const held = await endpoint.open("range");
    fetchImpl.mockReset().mockResolvedValueOnce(json(response, 409))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(endpoint.openVoice(held, voiceOptions())).rejects.toMatchObject({ code });
    expect(createWebSocket).not.toHaveBeenCalled();
    await endpoint.close();
  });

  it.each(services.start.conflicts)("reports the fixture conflict $client_code for a bound Start", async (refusal) => {
    const held = { session_id: "session", ...services.greetings.opening_with_legacy };
    const { endpoint, fetchImpl } = setup({ held });
    const opening = await endpoint.open("range");
    fetchImpl.mockReset().mockResolvedValueOnce(json(refusal.body, refusal.status))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const { service_id: serviceId, binding } = services.start.ticket;
    await expect(endpoint.openVoice(opening, { ...voiceOptions(), selection: { serviceId, binding } }))
      .rejects.toMatchObject({ code: refusal.client_code });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual(services.start.ticket);
    await endpoint.close();
  });

  it("never sends an unbound ticket for a saved service on a legacy Opening", async () => {
    const { endpoint, fetchImpl } = setup();
    const opening = await endpoint.open("range");
    const { service_id: serviceId, binding } = services.start.ticket;
    await expect(endpoint.openVoice(opening, { ...voiceOptions(), selection: { serviceId, binding } }))
      .rejects.toThrow("service_incompatible");
    expect(fetchImpl).toHaveBeenCalledOnce();
    await endpoint.close();
  });

  it("requires an enabled exact Opening and selected device before ticket issuance", async () => {
    const { endpoint, fetchImpl } = setup();
    const held = await endpoint.open("range");
    await expect(endpoint.openVoice({ ...held }, voiceOptions())).rejects.toMatchObject({ code: "voice_unavailable" });
    await expect(endpoint.openVoice(held, { ...voiceOptions(), deviceId: "wrong" })).rejects.toMatchObject({ code: "voice_unavailable" });
    expect(openVoiceWebSocket).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledOnce();
    await endpoint.close();
  });
});

describe("voice credential renewal", () => {
  it.each([
    { ...enabled, transport: {} },
    { ...enabled, greeting: { ...enabled.greeting, voice: { ...enabled.greeting.voice, controls: 2 } } },
    { ...enabled, greeting: { ...enabled.greeting, capabilities: [...enabled.greeting.capabilities, "voice.notices.v1"] } },
    { ...enabled, greeting: { ...enabled.greeting, capabilities: [...enabled.greeting.capabilities, "voice.clock.v1"] } },
    { ...enabled, greeting: { ...enabled.greeting, capabilities: [...enabled.greeting.capabilities, "voice.approvals.v1"] } },
  ])("continues after bearer rotation and stops when the renewed voice contract changes", async (changed) => {
    vi.useFakeTimers();
    let bearer = "original";
    const newOpening = (value) => ({ ...value, grant_expires_at: new Date(Date.now() + 30000).toISOString() });
    const grant = { identity: { origin, deviceId: "beast" }, token: () => bearer, expiresAt: () => Date.now() + 45000,
      renew: async () => { bearer = "rotated"; }, close: vi.fn() };
    let renewals = 0;
    const fetchImpl = vi.fn(async (_url, options) => {
      if (options.method === "PATCH") {
        renewals += 1;
        return json(newOpening(renewals === 1 ? enabled : changed));
      }
      if (options.method === "DELETE") return new Response(null, { status: 204 });
      if (options.body?.includes("opening_generation")) return json({ ticket: token,
        expires_at: new Date(Date.now() + 15000).toISOString(), opening_generation: "generation" }, 201);
      return json(newOpening(enabled));
    });
    const endpoint = createBrowserHttpEndpoint({ grant, fetchImpl, callerOrigin: "https://dev.example" });
    try {
      const held = await endpoint.open("range");
      await endpoint.openVoice(held, voiceOptions());
      const [adapter] = vi.mocked(openVoiceWebSocket).mock.calls.at(-1);
      await vi.advanceTimersByTimeAsync(20001);
      expect(renewals).toBe(1);
      expect(bearer).toBe("rotated");
      expect(adapter.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(20001);
      expect(renewals).toBe(2);
      expect(adapter.signal.aborted).toBe(true);
      expect(endpoint.voiceCurrent(held)).toBe(false);
    } finally {
      await endpoint.close();
      vi.useRealTimers();
    }
  });
});

it("keeps registered voice after an idle renewal renames the legacy model", async () => {
  vi.useFakeTimers();
  const opening = services.greetings.opening_with_legacy;
  const initial = { ...enabled, greeting: { ...opening.greeting, bridge_epoch: "epoch" }, transport: opening.transport };
  const renewed = { ...initial, greeting: { ...initial.greeting, voice: { ...initial.greeting.voice, model: "Renamed" } } };
  const grant = { identity: { origin, deviceId: "beast" }, token: () => "bearer", expiresAt: () => Date.now() + 45000,
    renew: async () => {}, close: vi.fn() };
  const fetchImpl = vi.fn(async (url, options) => {
    if (options.method === "DELETE") return new Response(null, { status: 204 });
    const expires = new Date(Date.now() + 30000).toISOString();
    if (url.endsWith("voice-tickets")) return json({ ticket: token, expires_at: expires, opening_generation: "generation" }, 201);
    return json({ ...(options.method === "PATCH" ? renewed : initial), grant_expires_at: expires });
  });
  const endpoint = createBrowserHttpEndpoint({ grant, fetchImpl, callerOrigin: "https://dev.example" });
  try {
    const held = await endpoint.open("range");
    await vi.advanceTimersByTimeAsync(20001);
    expect(fetchImpl.mock.calls.some(([, options]) => options.method === "PATCH")).toBe(true);
    await expect(endpoint.openVoice(held, voiceOptions())).rejects.toMatchObject({ code: "voice_unavailable" });
    const { service_id: serviceId, binding } = services.start.ticket;
    await expect(endpoint.openVoice(held, { ...voiceOptions(), selection: { serviceId, binding } })).resolves.toEqual({ token });
  } finally {
    await endpoint.close();
    vi.useRealTimers();
  }
});
