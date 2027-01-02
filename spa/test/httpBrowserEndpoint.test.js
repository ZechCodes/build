import { afterEach, describe, expect, it, vi } from "vitest";
import { createBrowserHttpEndpoint } from "../src/core/httpBrowserEndpoint.js";
import { createHttpRoutes } from "../src/core/httpRoutes.js";

const origin = "https://bridge.example";
const opening = { session_id: "session", opening_generation: "generation", grant_expires_at: new Date(Date.now() + 30000).toISOString(), greeting: {} };
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const grant = () => ({ identity: { origin, deviceId: "device" }, token: () => "device-token", expiresAt: () => Date.now() + 300000, renew: vi.fn(), close: vi.fn() });
afterEach(() => vi.useRealTimers());

describe("browser HTTP endpoint", () => {
  it("requests fresh discovery when a freshly minted bearer cannot open a session", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json({ error: "Invalid credential", error_code: "invalid_credential" }, 401));
    const endpoint = createBrowserHttpEndpoint({ grant: grant(), fetchImpl });
    await expect(endpoint.open("range")).rejects.toMatchObject({ code: "opening_refused" });
    expect(fetchImpl).toHaveBeenCalledOnce();
    endpoint.close();
  });
  it("sends only the device bearer with fixed redirect, cookie and metadata policy", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(opening)).mockResolvedValueOnce(json({ ok: true, result: {} })).mockResolvedValue(new Response(null, { status: 204 }));
    const endpoint = createBrowserHttpEndpoint({ grant: grant(), fetchImpl });
    await endpoint.open(">=3.24.0 <4.0.0");
    await endpoint.request(opening, { path: "/v1/tasks/t", method: "PATCH", body: { title: "a" } }, { subscriptionId: "stream", priority: "foreground", write: { operation_id: "op", after: ["previous"] } });
    const [url, options] = fetchImpl.mock.calls[1];
    expect(url).toBe(origin + "/v1/tasks/t");
    expect(options).toMatchObject({ credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", method: "PATCH" });
    expect(new Headers(options.headers).get("authorization")).toBe("Bearer device-token");
    expect(new Headers(options.headers).get("X-Build-Subscription")).toBe("stream");
    expect(new Headers(options.headers).get("X-Build-Priority")).toBe("user");
    expect(new Headers(options.headers).get("Idempotency-Key")).toBe("op");
    expect(new Headers(options.headers).get("X-Build-After")).toBe('["previous"]');
    endpoint.close();
  });

  it("uses a fresh one-use application binding and waits for its hello", async () => {
    let controller;
    const stream = new ReadableStream({ start(c) { controller = c; } });
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(opening))
      .mockResolvedValueOnce(json({ subscription_id: "stream", events_path: "/v1/subscriptions/stream/events", opening_generation: "generation" }))
      .mockResolvedValueOnce(new Response(stream, { headers: { "content-type": "text/event-stream" } }))
      .mockResolvedValue(new Response(null, { status: 204 }));
    const endpoint = createBrowserHttpEndpoint({ grant: grant(), fetchImpl });
    await endpoint.open("range");
    let ready = false;
    const pending = endpoint.subscribe(opening, () => {}).then((value) => { ready = true; return value; });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    expect(ready).toBe(false);
    controller.enqueue(new TextEncoder().encode(`event: hello\ndata: ${JSON.stringify({ subscription_id: "stream", opening_generation: "generation", durable: false })}\n\n`));
    expect((await pending).binding).toBe("stream");
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body)).toEqual({ kind: "application" });
    endpoint.close();
  });

  it("refuses redirected event paths and body overflow without sending", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(opening)).mockResolvedValueOnce(json({ subscription_id: "s", events_path: "https://evil.example", opening_generation: "generation" })).mockResolvedValue(new Response(null, { status: 204 }));
    const endpoint = createBrowserHttpEndpoint({ grant: grant(), fetchImpl });
    await endpoint.open("range");
    await expect(endpoint.subscribe(opening, () => {})).rejects.toThrow();
    await expect(endpoint.request(opening, { path: "/v1/data", method: "POST", body: { big: "x".repeat(200) }, requestMaxBytes: 20 }, {})).rejects.toMatchObject({ uncertain: false });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    endpoint.close();
  });

  it("hard-closes on a hanging revalidation without extending authority", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(opening)).mockImplementation(() => new Promise(() => {}));
    const endpoint = createBrowserHttpEndpoint({ grant: grant(), fetchImpl });
    const lost = vi.fn(); endpoint.onLost(lost);
    await endpoint.open("range");
    await vi.advanceTimersByTimeAsync(31000);
    expect(lost).toHaveBeenCalledTimes(1);
    await expect(endpoint.request(opening, { path: "/v1/health", method: "GET" }, {})).rejects.toThrow();
    endpoint.close();
  });

  it("honors an explicit disabled deadline through response-body completion", async () => {
    vi.useFakeTimers();
    let resolve;
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(opening)).mockImplementationOnce(() => new Promise((done) => { resolve = done; })).mockResolvedValue(new Response(null, { status: 204 }));
    const endpoint = createBrowserHttpEndpoint({ grant: grant(), fetchImpl });
    const held = await endpoint.open("range");
    let settled = false;
    const pending = endpoint.request(held, { path: "/v1/slow", method: "GET" }, { timeoutMs: null, subscriptionId: "stream" }).then((value) => { settled = true; return value; });
    await vi.advanceTimersByTimeAsync(13000);
    expect(settled).toBe(false);
    resolve(json({ ok: true, result: {} }));
    await pending; endpoint.close();
  });

  it("preserves a domain 403 without retiring healthy endpoint authority", async () => {
    const denied = { error: "Scope does not permit this action", error_code: "forbidden_scope", retryable: false };
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(opening)).mockResolvedValueOnce(json(denied, 403)).mockResolvedValue(new Response(null, { status: 204 }));
    const endpoint = createBrowserHttpEndpoint({ grant: grant(), fetchImpl });
    const lost = vi.fn(); endpoint.onLost(lost);
    const held = await endpoint.open("range");
    expect(await endpoint.request(held, { path: "/v1/action", method: "POST", body: {} }, { subscriptionId: "stream" })).toEqual(denied);
    expect(lost).not.toHaveBeenCalled(); endpoint.close();
  });

  it("preserves retryable HTTP 429 without closing the opening", async () => {
    const denied = { error: "Overloaded", error_code: "overloaded", retryable: true };
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(opening))
      .mockResolvedValueOnce(json(denied, 429)).mockResolvedValueOnce(json({ ok: true, result: {} }))
      .mockResolvedValue(new Response(null, { status: 204 }));
    const endpoint = createBrowserHttpEndpoint({ grant: grant(), fetchImpl });
    const lost = vi.fn(); endpoint.onLost(lost);
    const held = await endpoint.open("range");
    const route = { path: "/v1/health", method: "GET" };
    expect(await endpoint.request(held, route, {})).toEqual(denied);
    expect(await endpoint.request(held, route, {})).toMatchObject({ ok: true });
    expect(lost).not.toHaveBeenCalled(); endpoint.close();
  });

  it("reports an incompatible lifecycle refusal without relabeling it as failed account authority", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json({ error: "Unsupported API range", error_code: "unsupported_version", retryable: false }, 426));
    const endpoint = createBrowserHttpEndpoint({ grant: grant(), fetchImpl });
    await expect(endpoint.open("old range")).rejects.toMatchObject({ code: "unsupported", uncertain: false });
    endpoint.close();
  });
});

it("maps only the advertised model catalog opt-in to a fixed GET Accept header", async () => {
  const held = { ...opening, greeting: { capabilities: ["models.dynamicCatalog"] } };
  const fetchImpl = vi.fn().mockResolvedValueOnce(json(held)).mockImplementation(async () => json({ ok: true }));
  const endpoint = createBrowserHttpEndpoint({ grant: grant(), fetchImpl });
  try {
    await endpoint.open("range");
    const routes = createHttpRoutes({ version: 1, operations: [{
      method: "models.list", operationId: "models_list", verb: "GET",
      path: "/v1/models", pathParams: [], body: "remaining",
    }] });
    await endpoint.request(held, routes.request("models.list", { include_dynamic: true }), {});
    await endpoint.request(held, routes.request("models.list"), {});
    const [, dynamic, legacy] = fetchImpl.mock.calls;
    expect(dynamic[0]).toBe(origin + "/v1/models");
    expect(dynamic[1].body).toBeUndefined();
    expect(new Headers(dynamic[1].headers).get("Accept")).toBe("application/json; build-model-catalog=dynamic");
    expect(new Headers(legacy[1].headers).get("Accept")).toBe("application/json");
    expect(() => routes.request("models.list", { include_dynamic: "arbitrary" })).toThrow();
    expect(() => routes.request("models.list", { headers: { Accept: "arbitrary" } })).toThrow();
    await expect(endpoint.request(held, routes.request("models.list"), { headers: { Accept: "arbitrary" } })).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  } finally { endpoint.close(); }
});

it("refuses a dynamic catalog GET on an older Opening without sending it", async () => {
  const fetchImpl = vi.fn().mockResolvedValueOnce(json(opening)).mockImplementation(async () => new Response(null, { status: 204 }));
  const endpoint = createBrowserHttpEndpoint({ grant: grant(), fetchImpl });
  try {
    const held = await endpoint.open("range");
    await expect(endpoint.request(held, {
      path: "/v1/models", method: "GET", operationId: "models_list", dynamicModels: true,
    }, {})).rejects.toMatchObject({ code: "unsupported" });
    expect(fetchImpl).toHaveBeenCalledOnce();
  } finally { endpoint.close(); }
});

describe("asset reads", () => {
  const opened = async (fetchImpl) => {
    const endpoint = createBrowserHttpEndpoint({ grant: grant(), fetchImpl });
    await endpoint.open("range");
    return endpoint;
  };

  it("sends one authorized GET to the verified origin, without redirects or a credential in the URL", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(opening)).mockResolvedValue(new Response("abc"));
    const endpoint = await opened(fetchImpl);
    await endpoint.fetchAsset(opening, { "X-Build-Asset": "e30", Range: "bytes=0-2" }, new AbortController().signal);
    const [url, options] = fetchImpl.mock.calls[1];
    expect(url).toBe(`${origin}/v1/assets`);
    expect(options).toMatchObject({ method: "GET", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store" });
    expect(Object.fromEntries(new Headers(options.headers))).toMatchObject({
      authorization: "Bearer device-token", "x-build-session": "session", "x-build-asset": "e30", range: "bytes=0-2",
    });
    endpoint.close();
  });

  it("ends a read with the endpoint and refuses another opening's", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(opening)).mockResolvedValue(new Response("abc"));
    const endpoint = await opened(fetchImpl);
    const { signal } = new AbortController();
    await expect(endpoint.fetchAsset({ ...opening, session_id: "other" }, {}, signal)).rejects.toMatchObject({ code: "scope_ended" });
    await endpoint.fetchAsset(opening, {}, signal);
    const sent = fetchImpl.mock.calls[1][1].signal;
    expect(sent.aborted).toBe(false);
    endpoint.close();
    expect(sent.aborted).toBe(true);
    await expect(endpoint.fetchAsset(opening, {}, signal)).rejects.toThrow();
  });
});

it("sends the literal v2 query with no body and returns the typed error", async () => {
  const denial = { status: 400, code: "invalid_cursor", message: "Start a new page", request_id: "page-1", retryable: false };
  const fetchImpl = vi.fn().mockResolvedValueOnce(json(opening))
    .mockResolvedValueOnce(json(denial, 400)).mockResolvedValue(new Response(null, { status: 204 }));
  const endpoint = createBrowserHttpEndpoint({ grant: grant(), fetchImpl });
  try {
    const held = await endpoint.open("range");
    const path = "/v2/projects/p/tasks?label=c%2B%2B&cursor=other";
    const route = { operationId: "v2.tasks.list", method: "GET", path };
    expect(await endpoint.request(held, route, { requestId: "page-1" })).toEqual(denial);
    const [url, request] = fetchImpl.mock.calls[1];
    expect(url).toBe(origin + path);
    expect(request.method).toBe("GET");
    expect(request.body).toBeUndefined();
    expect(new Headers(request.headers).get("x-build-request-id")).toBe("page-1");
  } finally { endpoint.close(); }
});

it("sends an authorized detail validator and handles a bodyless 304", async () => {
  const fetchImpl = vi.fn().mockResolvedValueOnce(json(opening))
    .mockResolvedValueOnce(new Response(null, { status: 304, headers: { ETag: '"one"' } }))
    .mockResolvedValue(new Response(null, { status: 204 }));
  const endpoint = createBrowserHttpEndpoint({ grant: grant(), fetchImpl });
  try {
    const held = await endpoint.open("range");
    const route = { v2: true, operationId: "v2.tasks.detail", method: "GET",
      path: "/v2/tasks/t", params: { ifNoneMatch: '"one"' } };
    expect(await endpoint.request(held, route, { requestId: "detail" })).toEqual({ unchanged: true, etag: '"one"' });
    expect(new Headers(fetchImpl.mock.calls[1][1].headers).get("if-none-match")).toBe('"one"');
  } finally { endpoint.close(); }
});
