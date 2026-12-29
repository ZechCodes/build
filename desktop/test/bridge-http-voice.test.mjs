import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { installBridgeHttpIpc } from "../src/bridge-http-ipc.mjs";
import { APP_URL } from "../src/security-policy.mjs";
import { answerUpgrade, controlRefreshTimer, useBridgePeers } from "./helpers/bridge-peer.mjs";

const serviceContract = JSON.parse(readFileSync(new URL("../../fixtures/api/voice/services.json", import.meta.url)));
const manifest = JSON.parse(readFileSync(new URL("../src/bridge-http-resources.json", import.meta.url)));
const { peer: bridgePeer, withoutTrust } = useBridgePeers();

const VOICE_EVENT = "build:bridge-http-voice-event";
const callerOrigin = new URL(APP_URL).origin;
const generation = "00000000-0000-4000-8000-000000000002";
const attempt = "00000000-0000-4000-8000-000000000021";
const secondAttempt = "00000000-0000-4000-8000-000000000022";
const terminalAttempt = "00000000-0000-4000-8000-000000000031";
const ticket = "T".repeat(42) + "A";
const takeover = "K".repeat(42) + "A";
const bearer = "fixture-device-bearer";
const rotatedBearer = "fixture-rotated-bearer";
const signIn = "fixture-hosted-bearer";
const refreshedSignIn = "fixture-refreshed-hosted-bearer";
const secrets = [ticket, takeover, bearer, rotatedBearer, signIn, refreshedSignIn];
const readWrite = "bridge:read bridge:write";
const soon = () => new Date(Date.now() + 10_000).toISOString();
const frame = (body) => Buffer.from(JSON.stringify({ v: 1, ...body }));

function voiceOpening(change = () => {}) {
  const value = {
    session_id: "00000000-0000-4000-8000-000000000001", opening_generation: generation,
    grant_expires_at: new Date(Date.now() + 30_000).toISOString(),
    greeting: {
      api_version: "3.41.0", bridge_epoch: "epoch-one", journal_incarnation: "journal",
      capabilities: ["bridge.epoch", "term.websocket", "voice.duplex.v1", "voice.tools.v1", "voice.announcements.v1", "voice.context.v1", "voice.notices.v1", "voice.clock.v1", "voice.approvals.v1"],
      voice: { adapter: "edgeinstant", model: "Test voice", controls: 2 },
    },
    transport: {
      resource_manifest_version: 1, terminal: "webrtc", durable_events: false,
      operation_ids: manifest.operations.map(({ operationId }) => operationId),
      terminal_websocket: { version: 1, protocol: "build.term.v1" },
      voice_websocket: { version: 1, protocol: "build.voice.v1" },
    },
  };
  change(value);
  return value;
}

function dropCapability({ greeting }, dropped) {
  greeting.capabilities = greeting.capabilities.filter((capability) => capability !== dropped);
}

function json(response, status, body) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

function answerTickets(response, { url }) {
  if (!/^\/v1\/(?:voice|terminal)-tickets$/u.test(url)) return response.writeHead(404).end();
  json(response, 201, { ticket, expires_at: soon(), opening_generation: generation });
}

const refuseVoice = (status, body) => (response) => json(response, status, body);
const peer = (t, options) => bridgePeer(t, { respond: answerTickets, ...options });

async function desktop(t, remote, {
  opening = voiceOpening, scope = readWrite, origin = remote.origin, request = fetch,
  mints = [{ access_token: bearer }],
} = {}) {
  const contents = new EventEmitter();
  const events = [];
  const deliveries = new EventEmitter();
  let failDelivery = false;
  contents.mainFrame = { url: APP_URL, send(channel, event) {
    if (failDelivery) throw new Error("Render frame was disposed");
    events.push({ channel, ...event });
    deliveries.emit("event");
  } };
  contents.send = () => {};
  let handler;
  let auth = { accessToken: signIn, generation: 1 };
  let mint = 0;
  const renewals = [];
  const ipc = installBridgeHttpIpc({
    ipcMain: { handle(_channel, callback) { handler = callback; } },
    getAuth: () => auth, getWebContents: () => contents, manifest,
    fetch(url, options) {
      if (url.endsWith("/http-credentials")) renewals.push([options.headers.Authorization, JSON.parse(options.body).previous_token]);
      if (url.startsWith(callerOrigin + "/api/")) return new Response(JSON.stringify({
        origin, issuer: callerOrigin, account_id: "account", device_id: "device",
        endpoint_epoch: "epoch", family_id: "family", scope,
        expires_at: Math.floor(Date.now() / 1000) + 300, ...mints[Math.min(mint++, mints.length - 1)],
      }));
      if (url === origin + "/v1/sessions" && options.method === "POST")
        return new Response(JSON.stringify(opening()));
      return request(url, options);
    },
  });
  ipc.attach(contents);
  t.after(() => ipc.clear());
  const invoke = (method, args, senderFrame = contents.mainFrame, sender = contents) =>
    handler({ sender, senderFrame }, method, args);
  const resumed = await invoke("resume", [{ deviceId: "device", endpointEpoch: "epoch", familyId: "family", origin }]);
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  const { handle } = resumed.value;
  const opened = await invoke("open", [handle, "1"]);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const voiceEvents = () => events.filter(({ channel }) => channel === VOICE_EVENT);
  return {
    ipc, contents, events, voiceEvents, invoke, handle, renewals,
    refreshSignIn() { auth = { ...auth, accessToken: refreshedSignIn, previousToken: auth.accessToken }; },
    open: (id = attempt, body = {}) => invoke("voiceOpen", [handle, id, { opening_generation: generation, ...body }]),
    signOut() { auth = null; },
    disposeFrame() { failDelivery = true; },
    async waitForVoice(count) {
      while (voiceEvents().length < count) await once(deliveries, "event");
      return voiceEvents();
    },
  };
}

async function connect(t, options, peerOptions) {
  const remote = await peer(t, peerOptions);
  const h = await desktop(t, remote, options);
  const connected = once(remote.wss, "connection");
  const result = await h.open();
  assert.equal(result.ok, true, JSON.stringify(result));
  const [socket] = await connected;
  return { ...h, remote, socket };
}

async function openTerminal(h) {
  const connected = once(h.remote.wss, "connection");
  const result = await h.invoke("terminalOpen", [h.handle, terminalAttempt, { opening_generation: generation }]);
  assert.equal(result.ok, true, JSON.stringify(result));
  return { terminal: result.value.terminal, socket: (await connected)[0] };
}

async function terminalWorks(h, { terminal, socket }, id = "1") {
  const received = once(socket, "message");
  assert.equal((await h.invoke("terminalCall", [terminal, "ping", {}, id])).ok, true);
  assert.equal(JSON.parse((await received)[0]).method, "ping");
}

async function sendsAudio(h, body = { kind: "heartbeat" }) {
  const received = once(h.socket, "message");
  const bytes = frame(body);
  assert.deepEqual(await h.invoke("voiceSend", [attempt, new Uint8Array(bytes)]), { ok: true, value: undefined });
  assert.deepEqual(await received, [bytes, true]);
}

async function receivesAudio(h, body = { kind: "heartbeat" }) {
  const count = h.voiceEvents().length + 1;
  const bytes = frame(body);
  h.socket.send(bytes);
  const event = (await h.waitForVoice(count)).at(-1);
  assert.equal(event.type, "message");
  assert.equal(event.voice, attempt);
  assert.deepEqual(Buffer.from(event.data), bytes);
  assert.equal(event.data.buffer.byteLength, bytes.length);
  assert.equal((await h.invoke("voiceConsume", [attempt, event.sequence])).ok, true);
}

const closeCode = (h) => h.voiceEvents().find(({ type }) => type === "close")?.code;

test("main gets the ticket and dials voice; the page sees only opaque audio frames", async (t) => {
  const tools = [{ name: "get_context", description: "Look", parameters: {} }];
  const remote = await peer(t);
  const h = { ...await desktop(t, remote), remote };
  const connected = once(remote.wss, "connection");
  const opened = await h.open(attempt, { tools });
  assert.deepEqual(opened, { ok: true, value: undefined });
  [h.socket] = await connected;
  const [request] = remote.requests;
  assert.equal(request.method + " " + request.url, "POST /v1/voice-tickets");
  assert.deepEqual(JSON.parse(request.body), { opening_generation: generation, tools });
  assert.equal(request.headers.authorization, "Bearer " + bearer);
  assert.equal(request.headers.origin, callerOrigin);
  assert.equal(request.headers["x-build-session"], voiceOpening().session_id);
  assert.equal(request.headers.cookie, undefined);
  const [{ url, headers }] = remote.upgrades;
  assert.equal(url, "/v1/voice");
  assert.equal(headers.origin, callerOrigin);
  assert.equal(headers["sec-websocket-protocol"], "build.voice.v1,ticket." + ticket);
  for (const name of ["authorization", "cookie", "x-build-session", "sec-websocket-extensions"])
    assert.equal(headers[name], undefined, name);
  await sendsAudio(h);
  await receivesAudio(h);
  for (const secret of secrets) assert.ok(!JSON.stringify([opened, h.events]).includes(secret));
});

test("voice refuses a certificate for another host or from an untrusted issuer", async (t) => {
  const remote = await peer(t);
  const bypassTicket = () => new Response(
    JSON.stringify({ ticket, expires_at: soon(), opening_generation: generation }),
    { status: 201, headers: { "content-type": "application/json", "cache-control": "no-store" } },
  );
  const wrongHost = await desktop(t, remote, {
    origin: remote.origin.replace("localhost", "127.0.0.1"), request: bypassTicket,
  });
  assert.equal((await wrongHost.open()).error.code, "connection_lost");
  const untrusted = await desktop(t, remote, { request: bypassTicket });
  await withoutTrust(async () => assert.equal((await untrusted.open()).error.code, "connection_lost"));
  assert.deepEqual(remote.upgrades, []);
});

for (const [name, upgrade] of [
  ["another protocol", (request, socket) => answerUpgrade(request, socket, { protocols: ["build.term.v1"] })],
  ["compression", (request, socket) => answerUpgrade(request, socket, {
    protocols: ["build.voice.v1"], headers: { "Sec-WebSocket-Extensions": "permessage-deflate" },
  })],
  ["a redirect", (_request, socket) => socket.end("HTTP/1.1 307 Temporary Redirect\r\nLocation: /elsewhere\r\nContent-Length: 0\r\n\r\n")],
]) test("voice refuses an upgrade that answers with " + name, async (t) => {
  const remote = await peer(t, { upgrade });
  const h = await desktop(t, remote);
  assert.match((await h.open()).error.code, /^(?:protocol|connection_lost)$/u);
  assert.equal(remote.upgrades.length, 1);
  assert.deepEqual(h.voiceEvents(), []);
});

for (const [status, body, code] of [
  [401, { error: "unauthorized", error_code: "unauthorized", retryable: false }, "authentication"],
  [403, { error: "forbidden_scope", error_code: "forbidden_scope", retryable: false }, "voice_forbidden"],
  [409, { error: "busy", error_code: "busy", retryable: true }, "busy"],
  [409, { error: "takeover_stale", error_code: "takeover_stale", retryable: false }, "takeover_stale"],
  [429, { error: "overloaded", error_code: "overloaded", retryable: true }, "busy"],
  [503, { error: "unavailable", error_code: "unavailable", retryable: true }, "busy"],
  [500, { error: "secret detail" }, "protocol"],
]) test(`a ${status} ${body.error} ticket answer reaches the page as ${code} and keeps the device connected`, async (t) => {
  const remote = await peer(t, { respond: (response, request) =>
    (request.url === "/v1/voice-tickets" ? refuseVoice(status, body) : answerTickets)(response, request) });
  const h = { ...await desktop(t, remote), remote };
  assert.deepEqual((await h.open()).error, { code, message: `Bridge HTTP ${code.replaceAll("_", " ")}.` });
  assert.deepEqual(remote.upgrades, []);
  await terminalWorks(h, await openTerminal(h));
});

test("a takeover offer reaches the page as an opaque one-use id", async (t) => {
  const remote = await peer(t, { respond(response, request) {
    if (JSON.parse(request.body).takeover) return answerTickets(response, request);
    json(response, 409, {
      error: "takeover_available", error_code: "takeover_available",
      takeover, expires_at: soon(), opening_generation: generation,
    });
  } });
  const h = await desktop(t, remote);
  const offered = await h.open();
  assert.equal(offered.error.code, "takeover_available");
  assert.match(offered.error.takeover, /^[0-9a-f-]{36}$/u);
  assert.ok(!JSON.stringify(offered).includes(takeover));
  const invented = await h.open(attempt, { takeover: secondAttempt });
  assert.equal(invented.error.code, "takeover_stale");
  assert.equal(remote.requests.length, 1);
  assert.equal((await h.open(attempt, { takeover: offered.error.takeover })).ok, true);
  assert.equal(JSON.parse(remote.requests[1].body).takeover, takeover);
  await h.invoke("voiceClose", [attempt]);
  assert.equal((await h.open(attempt, { takeover: offered.error.takeover })).error.code, "takeover_stale");
});

for (const [name, change] of [
  ["has expired", { expires_at: new Date(0).toISOString() }],
  ["has no expiry", { expires_at: undefined }],
  ["has a malformed token", { takeover: "secret detail" }],
  ["belongs to another opening", { opening_generation: secondAttempt }],
]) test("a takeover offer that " + name + " ends that attempt, and voice can start again", async (t) => {
  const answers = [refuseVoice(409, {
    error: "takeover_available", error_code: "takeover_available",
    takeover, expires_at: soon(), opening_generation: generation, ...change,
  }), answerTickets];
  const remote = await peer(t, { respond: (response, request) => answers.shift()(response, request) });
  const h = await desktop(t, remote);
  assert.deepEqual((await h.open()).error, { code: "protocol", message: "Bridge HTTP protocol." });
  const retried = await h.open(secondAttempt);
  assert.equal(retried.ok, true, JSON.stringify(retried));
});

for (const [name, change] of [
  ["predates voice", (value) => { delete value.transport.voice_websocket; delete value.greeting.voice; value.greeting.capabilities.splice(2); }],
  ["has no voice model", (value) => { delete value.greeting.voice; }],
  ["speaks another voice version", (value) => { value.transport.voice_websocket.version = 2; }],
  ["speaks another voice protocol", (value) => { value.transport.voice_websocket.protocol = "build.voice.v2"; }],
]) test("a bridge that " + name + " gets no voice request and keeps its terminal", async (t) => {
  const remote = await peer(t);
  const h = { ...await desktop(t, remote, { opening: () => voiceOpening(change) }), remote };
  assert.equal((await h.open()).error.code, "voice_unavailable");
  assert.deepEqual(remote.requests, []);
  await terminalWorks(h, await openTerminal(h));
});

test("a read-only device grant cannot open voice", async (t) => {
  const remote = await peer(t);
  const h = await desktop(t, remote, { scope: "bridge:read" });
  assert.equal((await h.open()).error.code, "voice_forbidden");
  assert.deepEqual(remote.requests, []);
});

test("only the trusted main frame can use voice, and only with its own ids", async (t) => {
  const h = await connect(t);
  const calls = [
    ["voiceOpen", [h.handle, secondAttempt, { opening_generation: generation }]],
    ["voiceSend", [attempt, new Uint8Array(frame({ kind: "heartbeat" }))]],
    ["voiceConsume", [attempt, 1]],
    ["voiceClose", [attempt]],
  ];
  for (const [method, args] of calls) {
    assert.equal((await h.invoke(method, args, { url: APP_URL })).error.code, "untrusted_caller", method);
    assert.equal((await h.invoke(method, args, undefined, new EventEmitter())).error.code, "untrusted_caller", method);
  }
  assert.equal((await h.invoke("voiceClose", [secondAttempt])).error.code, "invalid_voice_handle");
  assert.equal((await h.open(attempt)).error.code, "duplicate_request");
  assert.equal((await h.open(secondAttempt)).error.code, "busy");
  await sendsAudio(h);
});

test("voice refuses malformed or oversized page messages without ending the session", async (t) => {
  const h = await connect(t);
  for (const bytes of [
    "text", [1, 2], {}, null, new Uint8Array(), new Uint16Array(4), new Uint8Array(16 * 1024 + 1).fill(32), new Uint8Array([0xff]),
  ]) assert.equal((await h.invoke("voiceSend", [attempt, bytes])).error.code, "invalid_params");
  for (const args of [[attempt], [attempt, new Uint8Array(1), 1], ["x", new Uint8Array(1)]])
    assert.equal((await h.invoke("voiceSend", args)).error.code, "invalid_params");
  for (const body of [{ extra: 1 }, { takeover: ticket }, { tools: "all" }, { opening_generation: 3 }])
    assert.equal((await h.open(secondAttempt, body)).error.code, "invalid_params");
  assert.equal((await h.invoke("voiceOpen", [h.handle, secondAttempt, { opening_generation: generation, tools: [{ text: "x".repeat(13 * 1024) }] }])).error.code, "invalid_params");
  await sendsAudio(h);
});

const spokenUpdate = (text) => ({ kind: "conversation.item.create", item: {
  type: "message", role: "user", content: [{ type: "input_text", text }],
} });

test("a spoken update reaches the bridge, and the mark on the calls after it reaches the page", async (t) => {
  const h = await connect(t);
  await sendsAudio(h, spokenUpdate("Task 7 is finished."));
  await receivesAudio(h, { kind: "response.function_call_arguments.done", response_id: "response-1", call_id: "call-1",
    name: "create_task", arguments: { text: "Tidy up" }, remaining_ms: 12_000, unprompted: true });
});

test("a spoken update gets the same size and type checks as any other page message", async (t) => {
  const h = await connect(t);
  const update = spokenUpdate("Task 7 is finished.");
  const oversized = frame(spokenUpdate("x".repeat(16 * 1024)));
  for (const bytes of [update, JSON.stringify(update), [...frame(update)], new Uint16Array(frame(update)), new Uint8Array(oversized)])
    assert.equal((await h.invoke("voiceSend", [attempt, bytes])).error.code, "invalid_params");
  await sendsAudio(h, update);
});

test("a message at the 16 KiB limit passes in both directions", async (t) => {
  const h = await connect(t);
  const pad = 16 * 1024 - frame({ pad: "" }).length;
  await sendsAudio(h, { pad: "x".repeat(pad) });
  await receivesAudio(h, { pad: "x".repeat(pad) });
});

for (const [name, data, options] of [
  ["an oversized message", Buffer.alloc(16 * 1024 + 1, 32), { binary: true }],
  ["a text message", "{}", { binary: false }],
]) test("the bridge sending " + name + " ends voice only", async (t) => {
  const h = await connect(t);
  const terminal = await openTerminal(h);
  h.socket.send(data, options);
  await h.waitForVoice(1);
  assert.deepEqual(h.voiceEvents().map(({ type, code }) => ({ type, code })), [{ type: "close", code: "protocol" }]);
  assert.equal((await h.invoke("voiceClose", [attempt])).error.code, "invalid_voice_handle");
  await terminalWorks(h, terminal);
});

test("a page that stops reading ends voice after eight seconds and nothing else", async (t) => {
  const h = await connect(t);
  const terminal = await openTerminal(h);
  const closed = once(h.socket, "close");
  const started = performance.now();
  h.socket.send(frame({ kind: "heartbeat" }));
  const events = await h.waitForVoice(2);
  assert.ok(performance.now() - started >= 7900);
  assert.deepEqual(events.map(({ type }) => type), ["message", "close"]);
  assert.equal(closeCode(h), "slow_peer");
  await closed;
  await terminalWorks(h, terminal);
  assert.equal((await h.open(secondAttempt)).ok, true);
});

test("unread messages are limited by count and by size", async (t) => {
  for (const [body, limit] of [[{ kind: "heartbeat" }, 128], [{ pad: "x".repeat(15 * 1024) }, 34]]) {
    const h = await connect(t);
    for (let count = 0; count <= limit; count += 1) h.socket.send(frame(body));
    while (closeCode(h) === undefined) await delay(5);
    assert.equal(closeCode(h), "slow_peer");
    assert.equal(h.voiceEvents().length, limit + 1);
  }
});

test("messages must be consumed once and in order", async (t) => {
  const h = await connect(t);
  h.socket.send(frame({ seq: 0 }));
  h.socket.send(frame({ seq: 1 }));
  const [first, second] = await h.waitForVoice(2);
  assert.equal((await h.invoke("voiceConsume", [attempt, second.sequence])).error.code, "invalid_params");
  assert.equal((await h.invoke("voiceConsume", [attempt, first.sequence])).ok, true);
  assert.equal((await h.invoke("voiceConsume", [attempt, first.sequence])).error.code, "invalid_params");
  assert.equal((await h.invoke("voiceConsume", [attempt, second.sequence])).ok, true);
});

test("a bridge that stops reading ends voice after eight seconds and nothing else", { timeout: 20_000 }, async (t) => {
  const h = await connect(t);
  const terminal = await openTerminal(h);
  h.socket._socket.pause();
  const block = new Uint8Array(16 * 1024).fill(32);
  // Loopback buffers take several megabytes before a write stops flushing.
  while (closeCode(h) === undefined) await h.invoke("voiceSend", [attempt, block]);
  assert.equal(closeCode(h), "slow_peer");
  await terminalWorks(h, terminal);
});

test("a page that floods main past its send limit ends voice only", async (t) => {
  const h = await connect(t);
  const terminal = await openTerminal(h);
  const block = new Uint8Array(12 * 1024).fill(32);
  const results = await Promise.all([1, 2].map(() => h.invoke("voiceSend", [attempt, block])));
  assert.equal(results[1].error.code, "slow_peer");
  assert.equal(closeCode(h), "slow_peer");
  await terminalWorks(h, terminal);
});

for (const [name, leave] of [
  ["navigates", (h) => h.contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false })],
  ["crashes", (h) => h.contents.emit("render-process-gone")],
  ["is destroyed", (h) => h.contents.emit("destroyed")],
  ["signs out", (h) => { h.signOut(); h.ipc.clear(); }],
]) test("voice ends at once when the page " + name, async (t) => {
  const h = await connect(t);
  const closed = once(h.socket, "close");
  leave(h);
  await closed;
  assert.equal((await h.invoke("voiceSend", [attempt, new Uint8Array(frame({}))])).ok, false);
});

test("a page that leaves during the ticket request never gets a voice socket", async (t) => {
  const held = Promise.withResolvers();
  const remote = await peer(t, { respond: (response, request) => held.resolve({ response, request }) });
  const h = await desktop(t, remote);
  const opening = h.open();
  const { response, request } = await held.promise;
  h.contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  assert.equal((await opening).ok, false);
  answerTickets(response, request);
  await delay(20);
  assert.deepEqual(remote.upgrades, []);
});

test("closing an unfinished open cancels it and frees the device for another", async (t) => {
  const held = Promise.withResolvers();
  let first = true;
  const remote = await peer(t, { respond(response, request) {
    if (first) { first = false; held.resolve(); } else answerTickets(response, request);
  } });
  const h = await desktop(t, remote);
  const opening = h.open();
  await held.promise;
  assert.equal((await h.invoke("voiceClose", [attempt])).ok, true);
  assert.equal((await opening).error.code, "scope_ended");
  assert.equal((await h.open(secondAttempt)).ok, true);
  assert.equal(remote.upgrades.length, 1);
});

test("a disposed frame ends voice and leaves the device usable", async (t) => {
  const h = await connect(t);
  const closed = once(h.socket, "close");
  h.disposeFrame();
  h.socket.send(frame({ kind: "heartbeat" }));
  await closed;
  assert.equal((await h.invoke("voiceClose", [attempt])).error.code, "invalid_voice_handle");
});

test("the bridge closing voice reports a lost connection once", async (t) => {
  const h = await connect(t);
  h.socket.close(1008, "private bridge detail");
  await h.waitForVoice(1);
  await delay(20);
  assert.deepEqual(h.voiceEvents(), [{ channel: VOICE_EVENT, voice: attempt, type: "close", code: "connection_lost" }]);
});

test("the bridge moving voice to another device says so", async (t) => {
  const h = await connect(t);
  h.socket.close(4001, "taken_over");
  await h.waitForVoice(1);
  assert.deepEqual(h.voiceEvents(), [{ channel: VOICE_EVENT, voice: attempt, type: "close", code: "taken_over" }]);
});

test("audio still being sent as voice moves does not hide the reason", async (t) => {
  const h = await connect(t);
  // The bridge keeps the connection until the app answers its close frame.
  h.socket._socket.pause();
  h.socket.close(4001, "taken_over");
  const refused = [];
  for (let turn = 0; turn < 20; turn += 1) {
    refused.push(h.invoke("voiceSend", [attempt, new Uint8Array(frame({ kind: "heartbeat" }))])
      .then(({ ok }) => ok || h.voiceEvents().map(({ code }) => code)));
    await delay(2);
  }
  h.socket._socket.resume();
  await h.waitForVoice(1);
  assert.equal(closeCode(h), "taken_over");
  assert.ok((await Promise.all(refused)).every((answer) => answer === true || answer[0] === "taken_over"));
});

async function renewable(t) {
  const nextRefresh = controlRefreshTimer(t);
  const patch = Promise.withResolvers();
  const h = await connect(t, {
    mints: [
      { access_token: bearer, expires_at: Math.floor(Date.now() / 1000) + 50 },
      { access_token: rotatedBearer },
    ],
  }, { respond(response, request) {
    if (request.method === "PATCH") patch.resolve({ response, request });
    else answerTickets(response, request);
  } });
  const refresh = await nextRefresh();
  return {
    ...h,
    async beginRenewal() {
      refresh();
      const { request } = await patch.promise;
      assert.equal(request.headers.authorization, "Bearer " + rotatedBearer);
    },
    async finishRenewal(opening = voiceOpening()) {
      json((await patch.promise).response, 200, opening);
      await nextRefresh();
    },
  };
}

test("audio keeps flowing on the same socket while the device token rotates", { timeout: 5000 }, async (t) => {
  const h = await renewable(t);
  const terminal = await openTerminal(h);
  const terminalClosed = once(terminal.socket, "close");
  await sendsAudio(h);
  await h.beginRenewal();
  await sendsAudio(h);
  await receivesAudio(h);
  await h.finishRenewal();
  await terminalClosed;
  await sendsAudio(h);
  await receivesAudio(h);
  assert.equal(closeCode(h), undefined);
  assert.equal(h.remote.upgrades.filter(({ url }) => url === "/v1/voice").length, 1);
});

test("audio keeps flowing on the same socket across a routine sign-in refresh", { timeout: 5000 }, async (t) => {
  const h = await renewable(t);
  await sendsAudio(h);
  h.refreshSignIn();
  await sendsAudio(h);
  await h.beginRenewal();
  await receivesAudio(h);
  await h.finishRenewal();
  await sendsAudio(h);
  await receivesAudio(h);
  assert.deepEqual(h.renewals.at(-1), ["Bearer " + refreshedSignIn, signIn]);
  assert.equal(closeCode(h), undefined);
  assert.equal(h.remote.upgrades.filter(({ url }) => url === "/v1/voice").length, 1);
  const shown = JSON.stringify(h.events);
  for (const secret of secrets) assert.ok(!shown.includes(secret));
});

for (const [name, change] of [
  ["bridge epoch", (value) => { value.greeting.bridge_epoch = "epoch-two"; }],
  ["voice model", (value) => { value.greeting.voice.model = "Other voice"; }],
  ["voice controls", (value) => { delete value.greeting.voice.controls; }],
  ["voice tools", (value) => dropCapability(value, "voice.tools.v1")],
  ["spoken updates", (value) => dropCapability(value, "voice.announcements.v1")],
  ["the starting map", (value) => dropCapability(value, "voice.context.v1")],
  ["voice notices", (value) => dropCapability(value, "voice.notices.v1")],
  ["voice clock", (value) => dropCapability(value, "voice.clock.v1")],
  ["voice approvals", (value) => dropCapability(value, "voice.approvals.v1")],
  ["voice protocol", (value) => { delete value.transport.voice_websocket; }],
]) test("a renewal that changes the " + name + " ends voice for this Opening", { timeout: 5000 }, async (t) => {
  const h = await renewable(t);
  const closed = once(h.socket, "close");
  await h.beginRenewal();
  await h.finishRenewal(voiceOpening(change));
  await closed;
  assert.equal(closeCode(h), "scope_ended");
  assert.equal((await h.open(secondAttempt)).error.code, "voice_unavailable");
  assert.equal((await openTerminal(h)).terminal.length, 36);
});

function registryOnlyOpening() {
  return voiceOpening(({ greeting, transport }) => {
    delete greeting.voice;
    dropCapability({ greeting }, "voice.duplex.v1");
    greeting.capabilities.push("voice.services.list", "voice.services.v1");
    if (!transport.operation_ids.includes("voice_services_list")) transport.operation_ids.push("voice_services_list");
  });
}

test("native voice requests require a bound registration and capability for a literal logging opt-in", async (t) => {
  const remote = await peer(t, { respond: refuseVoice(409, { error_code: "busy" }) });
  const { service_id, binding } = serviceContract.start.ticket;
  const older = await desktop(t, remote, { opening: registryOnlyOpening });
  assert.equal((await older.open(attempt, { service_id, binding, local_debug: true })).error?.code, "voice_unavailable");
  const current = await desktop(t, remote, { opening: () => {
    const value = registryOnlyOpening();
    value.greeting.capabilities.push("voice.debug.v1");
    return value;
  } });
  assert.equal((await current.open(attempt, { local_debug: true })).error?.code, "invalid_params");
  assert.equal((await current.open(attempt, { service_id, binding, local_debug: false })).error?.code, "invalid_params");
  assert.equal(remote.requests.length, 0);
  assert.equal((await current.open(attempt, { service_id, binding, local_debug: true })).error?.code, "busy");
  assert.deepEqual(JSON.parse(remote.requests[0].body), { opening_generation: generation, service_id, binding, local_debug: true });
});

for (const { status, body, client_code } of serviceContract.start.conflicts) {
  test(`a bound native Start preserves the selected identity and reports ${client_code}`, async (t) => {
    const remote = await peer(t, { respond: refuseVoice(status, body) });
    const { open } = await desktop(t, remote, { opening: registryOnlyOpening });
    const { service_id, binding } = serviceContract.start.ticket;
    const result = await open(attempt, { service_id, binding });
    assert.equal(result.error?.code, client_code);
    assert.deepEqual(JSON.parse(remote.requests[0].body), { opening_generation: generation, service_id, binding });
  });
}

test("a registry-only Opening refuses omitted and incomplete service identities before issuing a ticket", async (t) => {
  const remote = await peer(t);
  const { open } = await desktop(t, remote, { opening: registryOnlyOpening });
  assert.equal((await open()).error?.code, "voice_unavailable");
  assert.equal((await open(attempt, { service_id: "desk" })).error?.code, "invalid_params");
  assert.equal(remote.requests.length, 0);
});

test("idle renewal keeps registered voice after the legacy model is renamed", { timeout: 5000 }, async (t) => {
  const nextRefresh = controlRefreshTimer(t);
  const patch = Promise.withResolvers();
  const opening = (model) => voiceOpening(({ greeting, transport }) => {
    greeting.voice.model = model;
    greeting.capabilities.push("voice.services.list", "voice.services.v1");
    if (!transport.operation_ids.includes("voice_services_list")) transport.operation_ids.push("voice_services_list");
  });
  const remote = await peer(t, { respond(response, request) {
    if (request.method === "PATCH") patch.resolve(response);
    else answerTickets(response, request);
  } });
  const h = await desktop(t, remote, { opening: () => opening("Original"),
    mints: [{ access_token: bearer, expires_at: Math.floor(Date.now() / 1000) + 50 }, { access_token: rotatedBearer }] });
  (await nextRefresh())();
  json(await patch.promise, 200, opening("Renamed"));
  await nextRefresh();
  assert.equal((await h.open()).error?.code, "voice_unavailable");
  const { service_id, binding } = serviceContract.start.ticket;
  assert.equal((await h.open(secondAttempt, { service_id, binding })).ok, true);
});
