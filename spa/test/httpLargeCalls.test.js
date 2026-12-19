import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openHttpSession } from "../src/core/httpSession.js";
import { httpFailure } from "../src/core/httpEndpoint.js";
import { createHttpRoutes } from "../src/core/httpRoutes.js";
import { createLargeCallLane } from "../src/core/httpLargeCalls.js";

// The bridge runs one large call (a request body over 1 MiB: an attachment, a
// file write, an upload chunk) per session and refuses a second one that
// arrives meanwhile. The session sends its large calls one at a time, so every
// image a user picks uploads. Another session's large call can still get one
// refused; the bridge refuses before it reads the body, so the call goes again.
const route = (method, operationId, path, pathParams, limits = {}) => ({ method, operationId, verb: "POST", path, pathParams, queryParams: [], body: "remaining", ...limits });
const operations = [
  route("thread.attach", "thread_attach", "/v1/entities/{entity_id}/attachments", ["entity_id"], { requestMaxBytes: 7056044, responseMaxBytes: 8388608 }),
  route("thread.read", "thread_read", "/v1/entities/{entity_id}/read", ["entity_id"]),
];
const greeting = { api_version: "3.24.0", capabilities: ["bridge.epoch"], bridge_epoch: "epoch", journal_incarnation: "journal", ack_confirm_methods: [] };
const opening = { session_id: "session", opening_generation: "opening", grant_expires_at: new Date(Date.now() + 30000).toISOString(), greeting,
  transport: { resource_manifest_version: 1, operation_ids: operations.map((operation) => operation.operationId), terminal: "webrtc", durable_events: false } };
const overloaded = { error: "overloaded", error_code: "overloaded", retryable: true };
const stored = (request) => ({ ok: true, result: { stored: request.body.filename ?? request.operationId }, bridge_epoch: "epoch" });
const isLarge = (request) => request.requestMaxBytes > 1024 * 1024;
const attach = (filename) => ({ entity_id: "run-1", agent_id: "agent-1", filename, content_b64: "AAAA" });
const outcome = (promise) => promise.then((value) => ({ value }), (error) => ({ refused: error.error_code ?? error.name }));

// One large call at a time, as `opening.large_calls` admits them; a large call
// that arrives while another is in flight is refused at once.
function bridgeRunningOneLargeCall() {
  const running = [];
  const request = vi.fn((_opening, sent) => {
    if (isLarge(sent) && running.some(isLarge)) return Promise.resolve(overloaded);
    return new Promise((resolve) => { running.push(Object.assign(sent, { finish: () => resolve(stored(sent)) })); });
  });
  const finishOldest = async () => { running.shift()?.finish(); await vi.advanceTimersByTimeAsync(0); };
  return { request, finishOldest, sent: () => request.mock.calls.map(([, sent]) => sent.body.filename ?? sent.operationId) };
}

async function openWith(request) {
  const endpoint = {
    identity: { deviceId: "device" }, open: vi.fn().mockResolvedValue(opening), close: vi.fn(), request,
    subscribe: vi.fn(async (_opening, listener) => {
      await listener({ event: "hello", data: { durable: false, recovery: "current_state_refresh", bridge_epoch: "epoch", opening_generation: "opening" } });
      return { binding: "stream", close: vi.fn() };
    }),
  };
  const session = await openHttpSession({ endpoint, routes: createHttpRoutes({ version: 1, operations, exclusions: [] }) });
  session.allowRefresh();
  return session;
}

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("uploads every image attached at once on one session", async () => {
  const bridge = bridgeRunningOneLargeCall();
  const session = await openWith(bridge.request);
  const uploads = ["a.png", "b.png", "c.png"].map((filename) => outcome(session.rawCall("thread.attach", attach(filename))));
  await vi.advanceTimersByTimeAsync(0);
  expect(bridge.sent()).toEqual(["a.png"]);
  for (let sent = 0; sent < 3; sent += 1) await bridge.finishOldest();
  expect(await Promise.all(uploads)).toEqual([{ value: { stored: "a.png" } }, { value: { stored: "b.png" } }, { value: { stored: "c.png" } }]);
  expect(bridge.sent()).toEqual(["a.png", "b.png", "c.png"]);
});

it("sends an attach again when another session's large call makes the bridge refuse it", async () => {
  const request = vi.fn(async (_opening, sent) => (request.mock.calls.length <= 2 ? overloaded : stored(sent)));
  const session = await openWith(request);
  const upload = outcome(session.rawCall("thread.attach", attach("a.png")));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await upload).toEqual({ value: { stored: "a.png" } });
  expect(request).toHaveBeenCalledTimes(3);
});

const allStored = (...filenames) => filenames.map((filename) => ({ value: { stored: filename } }));

it("starts a waiting call's timeout when its turn comes", async () => {
  const bridge = bridgeRunningOneLargeCall();
  const session = await openWith(bridge.request);
  const uploads = ["a.png", "b.png"].map((filename) => outcome(session.rawCall("thread.attach", attach(filename))));
  await vi.advanceTimersByTimeAsync(10_000);
  await bridge.finishOldest();
  // 20 s after it was asked for, 10 s after it was sent: inside its own 12 s.
  await vi.advanceTimersByTimeAsync(10_000);
  await bridge.finishOldest();
  expect(await Promise.all(uploads)).toEqual(allStored("a.png", "b.png"));
});

it("sends a small call at once beside a large one", async () => {
  const bridge = bridgeRunningOneLargeCall();
  const session = await openWith(bridge.request);
  const upload = outcome(session.rawCall("thread.attach", attach("a.png")));
  const read = outcome(session.rawCall("thread.read", { entity_id: "run-1" }));
  await vi.advanceTimersByTimeAsync(0);
  expect(bridge.sent().sort()).toEqual(["a.png", "thread_read"]);
  await bridge.finishOldest(); await bridge.finishOldest();
  expect(await Promise.all([upload, read])).toEqual([...allStored("a.png"), { value: { stored: "thread_read" } }]);
});

it("drops a call cancelled while it waits and keeps the order of the rest", async () => {
  const bridge = bridgeRunningOneLargeCall();
  const session = await openWith(bridge.request);
  const cancel = new AbortController();
  const first = outcome(session.rawCall("thread.attach", attach("a.png")));
  const second = outcome(session.rawCall("thread.attach", attach("b.png"), { signal: cancel.signal }));
  const third = outcome(session.rawCall("thread.attach", attach("c.png")));
  await vi.advanceTimersByTimeAsync(0);
  cancel.abort(new DOMException("removed", "AbortError"));
  await vi.advanceTimersByTimeAsync(0);
  expect(await second).toEqual({ refused: "AbortError" });
  // The cancelled call's turn has not come, so the one behind it still waits.
  expect(bridge.sent()).toEqual(["a.png"]);
  await bridge.finishOldest(); await bridge.finishOldest();
  expect(await Promise.all([first, third])).toEqual(allStored("a.png", "c.png"));
  expect(bridge.sent()).toEqual(["a.png", "c.png"]);
});

it("ends every waiting call when the session closes", async () => {
  const bridge = bridgeRunningOneLargeCall();
  const session = await openWith(bridge.request);
  const uploads = ["a.png", "b.png", "c.png"].map((filename) => outcome(session.rawCall("thread.attach", attach(filename))));
  await vi.advanceTimersByTimeAsync(0);
  session.close();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await Promise.all(uploads)).toEqual([{ refused: "scope_ended" }, { refused: "scope_ended" }, { refused: "scope_ended" }]);
  expect(bridge.sent()).toEqual(["a.png"]);
});

it("keeps a refused call's turn while it waits to go again", async () => {
  const request = vi.fn(async (_opening, sent) => (request.mock.calls.length === 1 ? overloaded : stored(sent)));
  const session = await openWith(request);
  const uploads = ["a.png", "b.png"].map((filename) => outcome(session.rawCall("thread.attach", attach(filename))));
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await Promise.all(uploads)).toEqual(allStored("a.png", "b.png"));
  expect(request.mock.calls.map(([, sent]) => sent.body.filename)).toEqual(["a.png", "a.png", "b.png"]);
});

it("gives up 30 s after the first refusal, with the bridge's refusal and capped pauses", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const at = [];
  const request = vi.fn(async () => { at.push(performance.now()); return overloaded; });
  const session = await openWith(request);
  let error = null;
  const upload = session.rawCall("thread.attach", attach("a.png")).catch((caught) => { error = caught; });
  await vi.advanceTimersByTimeAsync(120_000);
  await upload;
  expect(error).toMatchObject({ error_code: "overloaded", retryable: true, uncertain: false, bridgeRefusal: true });
  const gaps = at.slice(1).map((time, index) => time - at[index]);
  expect(gaps.slice(0, 5)).toEqual([500, 1000, 2000, 4000, 4000]);
  expect(at.at(-1) - at[0]).toBeLessThanOrEqual(30_000);
  expect(at.at(-1) - at[0]).toBeGreaterThan(30_000 - 4000);
});

// A throttled or busy tab can wake a timer long after it was due. The clock is
// read again after the pause, so the late wake sends nothing.
it("sends nothing after the 30 s when a pause wakes late", async () => {
  const refused = { bridgeRefusal: true, retryable: true, error_code: "overloaded" };
  const starts = [];
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const lane = createLargeCallLane({ waitFor: (turn) => turn, pause: async () => { now = 31_000; } });
  const send = async () => { starts.push(now); throw refused; };
  await expect(lane({ requestMaxBytes: 2 * 1024 * 1024 }, undefined, send)).rejects.toBe(refused);
  expect(starts).toEqual([0]);
});

it.each([
  ["a permanent refusal", "thread.attach", () => Promise.resolve({ error: "invalid_params", error_code: "invalid_params", retryable: false })],
  ["a call that may have run", "thread.attach", () => Promise.reject(httpFailure("timeout", true))],
  ["a small call the bridge is too busy for", "thread.read", () => Promise.resolve(overloaded)],
])("does not send %s again", async (_name, method, fail) => {
  const request = vi.fn(fail);
  const session = await openWith(request);
  const call = outcome(session.rawCall(method, attach("a.png")));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await call).toHaveProperty("refused");
  expect(request).toHaveBeenCalledOnce();
});
