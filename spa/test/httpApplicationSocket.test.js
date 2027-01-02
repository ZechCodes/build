import { describe, expect, it, vi } from "vitest";
import { APPLICATION_PROTOCOL, openApplicationSocket } from "../src/core/httpApplicationSocket.js";

class TestSocket extends EventTarget {
  protocol = APPLICATION_PROTOCOL;
  send = vi.fn();
  close = vi.fn();
  emit(type, value) {
    const event = new Event(type);
    if (value) event.data = JSON.stringify(value);
    this.dispatchEvent(event);
  }
}

const hello = { type: "hello", binding: "binding", database_id: "database" };

function fixture() {
  const wire = new TestSocket();
  const accept = vi.fn();
  const lost = vi.fn();
  const controller = new AbortController();
  const createWebSocket = vi.fn(() => wire);
  const connecting = openApplicationSocket({ url: "wss://bridge.test/v2/events", ticket: "opaque", createWebSocket,
    signal: controller.signal, accept, lost, current: () => true });
  return { wire, accept, lost, createWebSocket, connecting };
}

describe("application WebSocket", () => {
  it("uses a subprotocol ticket and delivers ordered frames after hello", async () => {
    const { wire, accept, createWebSocket, connecting } = fixture();
    wire.emit("open");
    wire.emit("message", hello);
    const stream = await connecting;
    expect(stream.binding).toBe("binding");
    expect(createWebSocket).toHaveBeenCalledWith("wss://bridge.test/v2/events", [APPLICATION_PROTOCOL, "ticket.opaque"]);
    wire.emit("message", { type: "ping", nonce: "probe" });
    const frame = { type: "changed", subscription: "watch", resource: "/v2/threads/th/messages" };
    wire.emit("message", frame);
    await vi.waitFor(() => expect(accept).toHaveBeenCalledWith(frame));
    expect(wire.send).toHaveBeenCalledWith(JSON.stringify({ type: "pong", nonce: "probe" }));
    stream.close();
  });

  it("distinguishes a missed upgrade from a lost hello after upgrade", async () => {
    const blocked = fixture();
    blocked.wire.emit("error");
    await expect(blocked.connecting).rejects.toMatchObject({ code: "upgrade_unavailable" });
    const lost = fixture();
    lost.wire.emit("open");
    lost.wire.emit("close");
    await expect(lost.connecting).rejects.toMatchObject({ code: "stream_reset" });
    expect(lost.wire.close).toHaveBeenCalled();
  });

  it("closes on reset without dispatching later frames", async () => {
    const { wire, accept, lost, connecting } = fixture();
    wire.emit("open");
    wire.emit("message", hello);
    await connecting;
    wire.emit("message", { type: "reset", reason: "slow_reader" });
    wire.emit("message", { type: "changed" });
    await vi.waitFor(() => expect(lost).toHaveBeenCalledOnce());
    expect(accept).not.toHaveBeenCalled();
  });
});

it("only downgrades after the authenticated probe confirms the opening", async () => {
  const { createBrowserHttpEndpoint } = await import("../src/core/httpBrowserEndpoint.js");
  const now = Date.now();
  const opening = { session_id: "session", opening_generation: "generation", grant_expires_at: new Date(now + 30000).toISOString(),
    greeting: { bridge_epoch: "epoch" }, transport: { application_events: { version: 2, protocol: APPLICATION_PROTOCOL } } };
  for (const revoked of [false, true]) {
    const requests = [];
    let issues = 0;
    const endpoint = createBrowserHttpEndpoint({
      now: () => now, callerOrigin: "https://app.test", monotonic: () => 0,
      grant: { identity: { origin: "https://bridge.test" }, expiresAt: () => now + 60000, token: () => "grant", close: () => {} },
      createWebSocket: () => { const wire = new TestSocket(); queueMicrotask(() => wire.emit("error")); return wire; },
      fetchImpl: vi.fn(async (url, options) => {
        const path = new URL(url).pathname;
        requests.push([options.method, path]);
        if (options.method === "DELETE") return new Response(null, { status: 204 });
        if (path === "/v1/sessions") return Response.json(opening);
        if (path === "/v2/event-tickets") {
          issues += 1;
          return revoked && issues === 2
            ? Response.json({ error: "invalid_credential" }, { status: 401 })
            : Response.json({ ticket: "A".repeat(43) }, { status: 201 });
        }
        if (path === "/v1/subscriptions") return Response.json({ subscription_id: "sse", opening_generation: "generation", events_path: "/v1/subscriptions/sse/events" });
        const stream = new ReadableStream({ start(controller) {
          controller.enqueue(new TextEncoder().encode('event: hello\ndata: {"subscription_id":"sse"}\n\n'));
        } });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
      }),
    });
    const held = await endpoint.open(">=3 <4");
    try {
      if (revoked) await expect(endpoint.subscribe(held, vi.fn())).rejects.toMatchObject({ httpStatus: 401 });
      else expect((await endpoint.subscribe(held, vi.fn())).binding).toBe("sse");
      expect(issues).toBe(2);
      expect(requests.some(([method, path]) => method === "POST" && path === "/v1/subscriptions")).toBe(!revoked);
    } finally { await endpoint.close(); }
  }
});

it.each(["websocket", "sse"])("reports a renewal refusal when the bridge closes %s first", async (carrier) => {
  const { createBrowserHttpEndpoint } = await import("../src/core/httpBrowserEndpoint.js");
  vi.useFakeTimers();
  const started = Date.now();
  const opening = { session_id: "session", opening_generation: "generation", grant_expires_at: new Date(started + 30000).toISOString(),
    greeting: { bridge_epoch: "epoch" }, transport: { application_events: { version: 2, protocol: APPLICATION_PROTOCOL, changed_data: true } } };
  const wire = new TestSocket();
  const lost = vi.fn();
  const renewal = Promise.withResolvers();
  let events;
  const fetchImpl = vi.fn(async (url, { method }) => {
    const path = new URL(url).pathname;
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (method === "PATCH") return renewal.promise;
    if (path === "/v1/sessions") return Response.json(opening);
    if (path === "/v2/event-tickets") return Response.json({ ticket: "A".repeat(43) }, { status: 201 });
    if (carrier === "sse" && path === "/v1/subscriptions") {
      return Response.json({ subscription_id: "sse", opening_generation: "generation", events_path: "/v1/subscriptions/sse/events" });
    }
    if (carrier === "sse" && path === "/v1/subscriptions/sse/events") {
      const stream = new ReadableStream({ start(controller) {
        events = controller;
        controller.enqueue(new TextEncoder().encode('event: hello\ndata: {"subscription_id":"sse","database_id":"database","changed_data":true}\n\n'));
      } });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    }
    throw new Error("Unexpected SSE fallback");
  });
  const endpoint = createBrowserHttpEndpoint({
    callerOrigin: carrier === "sse" ? "https://bridge.test:9443" : "https://app.test",
    monotonic: () => Date.now() - started, fetchImpl,
    grant: { identity: { origin: "https://bridge.test" }, expiresAt: () => started + 120000, token: () => "grant", close: () => {} },
    createWebSocket: () => {
      queueMicrotask(() => { wire.emit("open"); wire.emit("message", hello); });
      return wire;
    },
  });
  try {
    endpoint.onLost(lost);
    const stream = await endpoint.subscribe(await endpoint.open(">=3 <4"), vi.fn());
    expect(stream.kind).toBe(carrier === "sse" ? "sse-v2" : "websocket");
    await vi.advanceTimersByTimeAsync(20000);
    expect(fetchImpl.mock.calls.some(([, request]) => request.method === "PATCH")).toBe(true);
    if (events) events.close();
    else wire.emit("close");
    await vi.advanceTimersByTimeAsync(0);
    expect(lost).not.toHaveBeenCalled();
    renewal.resolve(Response.json({ error: "scope denied", error_code: "forbidden_scope" }, { status: 403 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(lost).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: "forbidden_scope", stage: "renewal" }));
    expect(fetchImpl.mock.calls.filter(([url, request]) => request.method === "POST" && new URL(url).pathname === "/v1/subscriptions"))
      .toHaveLength(carrier === "sse" ? 1 : 0);
  } finally {
    await endpoint.close();
    vi.useRealTimers();
  }
});
