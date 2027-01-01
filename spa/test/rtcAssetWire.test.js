import { describe, expect, it } from "vitest";
import * as transport from "@build/secure-transport";
import { ASSET_FRAME_MAX, createAssetWire } from "../src/core/rtcAssetWire.js";

const binding = "000102030405060708090a0b0c0d0e0f";
const key = await transport.generateSessionKey();
const wire = (client, token = binding) => createAssetWire({
  client, binding: token,
  seal: (bytes) => transport.sealSessionBytes({ sessionKeyB64: key, bytes }),
  open: (bytes) => transport.openSessionBytes({ sessionKeyB64: key, bytes }),
});

describe("sealed WebRTC asset records", () => {
  it("authenticates control and raw asset bytes in order", async () => {
    const client = wire(true);
    const bridge = wire(false);
    const request = { type: "open", locator: { kind: "file", path: "image.png" }, credit: 8 };
    expect(await bridge.receive(await client.control(1, request))).toEqual({ id: 1, control: request });
    const bytes = Uint8Array.from({ length: 16_000 }, (_, index) => index % 256);
    const packet = await bridge.data(1, 8000, bytes);
    expect(packet.byteLength).toBeLessThanOrEqual(ASSET_FRAME_MAX);
    expect(await client.receive(packet)).toEqual({ id: 1, offset: 8000, bytes });
    await expect(client.receive(packet)).rejects.toThrow();
  });

  it("refuses reflection, tampering, cross-binding traffic and oversized input", async () => {
    const client = wire(true);
    const packet = await client.control(0, { type: "bind" });
    await expect(client.receive(packet)).rejects.toThrow();
    await expect(wire(false, "f".repeat(32)).receive(packet)).rejects.toThrow();
    packet[packet.length - 1] ^= 1;
    await expect(wire(false).receive(packet)).rejects.toThrow();
    await expect(wire(false).receive(new Uint8Array(ASSET_FRAME_MAX + 1))).rejects.toThrow();
  });

  it("carries later records as they are, and still checks each one", async () => {
    const client = wire(true);
    const bridge = wire(false);
    await bridge.receive(await client.control(0, { type: "bind" }));
    client.goClear();
    bridge.goClear();
    const packet = await client.control(1, { type: "cancel" });
    expect(new TextDecoder().decode(packet.subarray(34))).toBe('{"type":"cancel"}');
    const reflected = packet.slice();
    reflected[20] = 2;
    const otherPeer = packet.slice();
    otherPeer[4] ^= 1;
    for (const refused of [reflected, otherPeer, packet.slice(0, 33)]) {
      await expect(bridge.receive(refused)).rejects.toThrow();
    }
    expect(await bridge.receive(packet)).toEqual({ id: 1, control: { type: "cancel" } });
    await expect(bridge.receive(packet)).rejects.toThrow();
    const bytes = new Uint8Array(16_000).fill(7);
    const data = await bridge.data(1, 0, bytes);
    expect(data.byteLength).toBe(34 + 8 + 16_000);
    expect(await client.receive(data)).toEqual({ id: 1, offset: 0, bytes });
  });

  it("reads no clear record while sealed and no sealed record once clear", async () => {
    const sealed = wire(true);
    const clear = wire(true);
    clear.goClear();
    const control = { type: "open", padding: " ".repeat(64) };
    await expect(wire(false).receive(await clear.control(1, control))).rejects.toThrow();
    const bridge = wire(false);
    bridge.goClear();
    await expect(bridge.receive(await sealed.control(1, control))).rejects.toThrow();
  });
});
