import { expect, it, vi } from "vitest";
import * as sodium from "@build/secure-transport";
import { greetBridge, requestSessionHello } from "../src/core/changeEvents.js";
import { createAssetWire } from "../src/core/rtcAssetWire.js";
import { openSession } from "../src/core/session.js";
import { adoptDeviceSession, contextFor, resetDeviceContexts } from "../src/core/deviceContexts.js";
import { carrier, SUPPORTED_API, transport } from "./landingSessionFixture.js";

const binding = "000102030405060708090a0b0c0d0e0f";
const greeting = { api_version: SUPPORTED_API, asset_datachannel: { version: 1, binding } };
const sessionKeyB64 = await sodium.generateSessionKey();

class AssetChannel extends EventTarget {
  readyState = "open";
  bufferedAmount = 0;
  sent = [];
  send(bytes) { this.sent.push(bytes); }
  close() { this.readyState = "closed"; this.dispatchEvent(new Event("close")); }
  reply(bytes) { this.dispatchEvent(new MessageEvent("message", { data: bytes.buffer })); }
}

async function fixture() {
  const app = carrier();
  const channel = new AssetChannel();
  app.assetChannel = vi.fn(() => channel);
  const bridge = createAssetWire({ binding, client: false,
    seal: (bytes) => sodium.sealSessionBytes({ sessionKeyB64, bytes }),
    open: (bytes) => sodium.openSessionBytes({ sessionKeyB64, bytes }),
  });
  const session = await openSession({ deviceId: "dev-assets", transport: { ...sodium, ...transport }, rendezvous: {
    mint: async () => ({ sessionId: "asset-session", sessionKeyB64 }), signalCarrier: () => carrier(),
  } });
  return { session, app, channel, bridge };
}

it.each(["carrier greeting", "adopted greeting"])("enables assets after the bind ack with a %s", async (path) => {
  const { session, app, channel, bridge } = await fixture();
  const greet = (receivedGreeting) => greetBridge(session.call, { receivedGreeting, acceptGreeting: session.acceptGreeting });
  try {
    const adopted = path === "adopted greeting";
    if (!adopted) session.onCarrier(() => greet());
    const carried = session.peer(app);
    const heard = adopted ? requestSessionHello(session.call, true) : carried;
    await vi.waitFor(() => expect(app.sent.filter(({ method }) => method === "session.hello")).toHaveLength(1));
    app.answer("session.hello", greeting);
    if (adopted) await greet(await heard);
    else await heard;
    expect(session.assets).toBeNull();
    await vi.waitFor(() => expect(channel.sent).toHaveLength(1));
    expect(await bridge.receive(channel.sent[0])).toEqual({ id: 0, control: { type: "bind" } });
    channel.reply(await bridge.control(0, { type: "bound" }));
    await vi.waitFor(() => expect(session.assets?.library).toBe(true));
    const assets = session.assets;
    expect(app.sent.filter(({ method }) => method === "session.hello")).toHaveLength(1);
    await greet({ ...greeting, bridge_epoch: "landing-bridge-epoch" });
    expect(session.assets).toBe(assets);
    expect(app.assetChannel).toHaveBeenCalledTimes(1);
    session.onCarrier(() => {});
    await session.peer(carrier());
    expect(session.assets).toBeNull();
    expect(channel.readyState).toBe("closed");
  } finally { session.close(); }
});

it("keeps the active session when a wake candidate drops its hello", async () => {
  const active = await fixture();
  const candidate = await fixture();
  try {
    adoptDeviceSession(active.session);
    await active.session.peer(active.app);
    active.session.acceptGreeting({ ...greeting, bridge_epoch: "active-bridge" });
    await vi.waitFor(() => expect(active.channel.sent).toHaveLength(1));
    expect(await active.bridge.receive(active.channel.sent[0])).toEqual({ id: 0, control: { type: "bind" } });
    active.channel.reply(await active.bridge.control(0, { type: "bound" }));
    await vi.waitFor(() => expect(active.session.assets).not.toBeNull());
    const activeAssets = active.session.assets;
    await candidate.session.peer(candidate.app);
    const hello = requestSessionHello(candidate.session.call, true);
    await vi.waitFor(() => expect(candidate.app.sent).toHaveLength(1));
    candidate.app.answer("session.hello", greeting);
    expect(await hello).toMatchObject(greeting);
    expect(candidate.session.assets).toBeNull();
    expect(candidate.app.assetChannel).not.toHaveBeenCalled();
    candidate.session.close();
    expect(contextFor(active.session.deviceId).session).toBe(active.session);
    expect(active.session.assets).toBe(activeAssets);
    expect(active.channel.readyState).toBe("open");
  } finally {
    candidate.session.close();
    resetDeviceContexts();
  }
});

it("leaves the optional channel idle with a legacy greeting", async () => {
  const { session, app } = await fixture();
  try {
    await session.peer(app);
    session.acceptGreeting({ api_version: SUPPORTED_API, bridge_epoch: "older-bridge" });
    expect(session.assets).toBeNull();
    expect(app.assetChannel).not.toHaveBeenCalled();
  } finally { session.close(); }
});

const CLEAR = "dtls-binary-v1";
const offering = (...payload_protocols) => ({ ...greeting, bridge_epoch: "bridge",
  asset_datachannel: { version: 1, binding, payload_protocols } });

async function asked(payloadProtocol) {
  const it = await fixture();
  await it.session.peer(it.app);
  it.session.acceptGreeting(offering(payloadProtocol));
  await vi.waitFor(() => expect(it.channel.sent).toHaveLength(1));
  return { ...it, bind: await it.bridge.receive(it.channel.sent[0]) };
}

it("drops the payload layer once a bridge that offers it has bound the channel", async () => {
  const { session, channel, bridge, bind } = await asked(CLEAR);
  try {
    expect(bind).toEqual({ id: 0, control: { type: "bind", payload_protocol: CLEAR } });
    channel.reply(await bridge.control(0, { type: "bound", payload_protocol: CLEAR }));
    await vi.waitFor(() => expect(session.assets).not.toBeNull());
    bridge.goClear();
    const opening = session.assets.open(locator);
    await vi.waitFor(() => expect(channel.sent).toHaveLength(2));
    expect(await bridge.receive(channel.sent[1])).toMatchObject({ id: 1, control: { type: "open", locator } });
    channel.reply(await bridge.control(1, { type: "opened", asset: metadata(3) }));
    channel.reply(await bridge.data(1, 0, Uint8Array.of(1, 2, 3)));
    channel.reply(await bridge.control(1, { type: "finished" }));
    const reader = (await opening).stream.getReader();
    expect(await reader.read()).toEqual({ done: false, value: Uint8Array.of(1, 2, 3) });
  } finally { session.close(); }
});

it("stays sealed with a bridge that offers only protocols it does not know", async () => {
  const { session, bind } = await asked("dtls-binary-v9");
  try {
    expect(bind).toEqual({ id: 0, control: { type: "bind" } });
  } finally { session.close(); }
});

it.each([
  ["no protocol", CLEAR, { type: "bound" }],
  ["another protocol", CLEAR, { type: "bound", payload_protocol: "dtls-binary-v9" }],
  ["one nobody asked for", "dtls-binary-v9", { type: "bound", payload_protocol: CLEAR }],
])("closes when the bridge binds with %s", async (_, offered, answer) => {
  const { session, channel, bridge } = await asked(offered);
  try {
    channel.reply(await bridge.control(0, answer));
    await vi.waitFor(() => expect(channel.readyState).toBe("closed"));
    expect(session.assets).toBeNull();
  } finally { session.close(); }
});

it("closes when an unsealed record arrives before the channel is bound", async () => {
  const { session, channel, bridge } = await asked(CLEAR);
  try {
    bridge.goClear();
    channel.reply(await bridge.control(0, { type: "bound", payload_protocol: CLEAR, padding: " ".repeat(64) }));
    await vi.waitFor(() => expect(channel.readyState).toBe("closed"));
    expect(session.assets).toBeNull();
  } finally { session.close(); }
});

const etag = `"${"a".repeat(64)}"`;
const locator = { kind: "file", path: "clip.webm" };
const metadata = (size, offset = 0, length = size) => ({ size, offset, length, etag, mime: "video/webm" });

async function boundFixture() {
  const { session, app, channel, bridge } = await fixture();
  await session.peer(app);
  session.acceptGreeting({ ...greeting, bridge_epoch: "bridge" });
  let index = 0;
  const receive = async () => {
    await vi.waitFor(() => expect(channel.sent.length).toBeGreaterThan(index));
    return bridge.receive(channel.sent[index++]);
  };
  const say = async (id, control) => channel.reply(await bridge.control(id, control));
  expect(await receive()).toEqual({ id: 0, control: { type: "bind" } });
  await say(0, { type: "bound" });
  await vi.waitFor(() => expect(session.assets).not.toBeNull());
  return { session, channel, bridge, receive, say };
}

it("cancels a queued seek and a slow reader with no remaining credit", async () => {
  const { session, channel, bridge, receive, say } = await boundFixture();
  try {
    const first = session.assets.open(locator);
    const next = session.assets.open(locator, { range: { start: 40, end: 43 }, etag });
    const seek = new AbortController();
    const queued = session.assets.open(locator, { range: { start: 70 }, etag, signal: seek.signal });
    const cancelled = expect(queued).rejects.toMatchObject({ name: "AbortError" });
    expect(await receive()).toEqual({ id: 1, control: { type: "open", locator, credit: 8 } });
    expect(await receive()).toEqual({ id: 2, control: { type: "open", locator, credit: 8, range: { start: 40, end: 43 }, etag } });
    seek.abort();
    await cancelled;
    await say(1, { type: "opened", asset: metadata(128) });
    await say(2, { type: "opened", asset: metadata(128, 40, 3) });
    const [slow, range] = await Promise.all([first, next]);
    for (let offset = 0; offset < 8; offset++) {
      channel.reply(await bridge.data(1, offset, Uint8Array.of(offset)));
    }
    await slow.stream.cancel();
    expect(await receive()).toEqual({ id: 1, control: { type: "cancel" } });
    channel.reply(await bridge.data(2, 40, Uint8Array.of(40, 41, 42)));
    await say(2, { type: "finished" });
    const reader = range.stream.getReader();
    expect(await reader.read()).toEqual({ done: false, value: Uint8Array.of(40, 41, 42) });
    expect(await reader.read()).toEqual({ done: true, value: undefined });
  } finally { session.close(); }
});

it("requires an explicit finish even for an empty asset and ends stalled work on disconnect", async () => {
  const { session, channel, receive, say } = await boundFixture();
  try {
    const empty = session.assets.open(locator);
    expect((await receive()).id).toBe(1);
    await say(1, { type: "opened", asset: metadata(0) });
    const read = vi.fn();
    const emptyEnd = (await empty).stream.getReader().read().then(read);
    expect(read).not.toHaveBeenCalled();
    await say(1, { type: "finished" });
    await emptyEnd;
    expect(read).toHaveBeenCalledWith({ done: true, value: undefined });

    const stalled = session.assets.open(locator);
    expect((await receive()).id).toBe(2);
    await say(2, { type: "opened", asset: metadata(128) });
    const next = (await stalled).stream.getReader().read();
    const ended = expect(next).rejects.toMatchObject({ code: "network" });
    channel.close();
    await ended;
    expect(session.assets).toBeNull();
  } finally { session.close(); }
});
