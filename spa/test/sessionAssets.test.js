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
