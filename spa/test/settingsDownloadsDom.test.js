// @vitest-environment jsdom
// Settings → Downloads: the same block the first-run screen shows, for the
// second machine and for updating this one. Devices & keys links here from its
// empty-device sentence.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { asset, downloadsPayload, mintedCommand } from "./downloadsFixture.js";
import { mountAppSettingsCategory } from "./appSettingsMount.js";
import { wipeCache } from "../src/core/localCache.js";

const { channel } = vi.hoisted(() => ({ channel: { value: "prod" } }));
vi.mock("../src/config.js", async (original) => ({
  ...await original(),
  get BUILD_CHANNEL() { return channel.value; },
}));

const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];

const DOWNLOADS = downloadsPayload({
  platforms: [{ key: "linux-x86_64", label: "Linux · x86_64", url: asset("linux-x86_64") }],
});

let devices = [];
let downloads = async () => DOWNLOADS;
const { App, deviceListeners } = vi.hoisted(() => ({
  App: { devices: [], selectedDeviceId: null },
  deviceListeners: new Set(),
}));
const fetchDownloads = vi.fn(() => downloads());
const mintInstallCommand = vi.fn(async () => ({ install_command: mintedCommand(), expires_in_s: 600 }));

// No device context is registered here, so the creation device's catalog is the
// empty one — which is all this page's downloads block cares about.
vi.mock("../src/app.js", () => ({
  App,
  go: vi.fn(),
}));
vi.mock("../src/api.js", () => ({
  revokeDevice: async () => {},
  fetchDownloads: (...args) => fetchDownloads(...args),
  mintInstallCommand: (...args) => mintInstallCommand(...args),
}));
vi.mock("../src/devices.js", () => ({
  refreshDevices: async () => {
    App.devices = devices;
    for (const listener of [...deviceListeners]) listener(devices);
    return devices;
  },
  readCachedDevices: async () => {
    App.devices = devices;
    for (const listener of [...deviceListeners]) listener(devices);
    return devices;
  },
  onDevicesChanged: (listener) => {
    deviceListeners.add(listener);
    return () => deviceListeners.delete(listener);
  },
}));
vi.mock("../src/push.js", () => ({
  pushSupported: () => false,
  pushState: async () => "unsupported",
  enablePush: async () => {},
  disablePush: async () => {},
}));
vi.mock("../src/core/platform.js", () => ({ currentPlatformKey: () => "linux-x86_64" }));
vi.mock("../src/sheets/addDevice.js", () => ({ openAddDevice: () => {} }));

const openCategory = (category) => mountAppSettingsCategory(App, category);

beforeEach(async () => {
  channel.value = "prod";
  await wipeCache();
  vi.clearAllMocks();
  deviceListeners.clear();
  devices = [];
  downloads = async () => DOWNLOADS;
  App.devices = [];
  document.body.innerHTML = bodyHtml;
});

it("explains who can read each connection path even before a device is paired", async () => {
  await openCategory("account");
  const text = document.getElementById("root").textContent;
  expect(text).toContain("Who can read this connection?");
  expect(text).toContain("WebRTC encrypts traffic end to end between your app and bridge, including through TURN");
  expect(text).toContain(
    "Hosted HTTPS passes through Cloudflare. Cloudflare tunnels encrypt traffic in transit, but TLS terminates at Cloudflare’s edge, not at your Build bridge.",
  );
  expect(text).toContain("For personal HTTPS, who can read traffic depends on where your TLS or private tunnel ends.");
  expect(text).not.toMatch(/only paired devices|nothing else|servers move ciphertext/i);
  await openCategory("devices");
  expect(document.getElementById("root").textContent).toContain("Compare the fingerprint with the one your bridge printed.");
});

describe("Settings → Downloads", () => {
  it("mounts the same downloads block the gate shows, for this browser's platform", async () => {
    await openCategory("downloads");
    await vi.waitFor(() => expect(document.querySelector("#downloads a.btn.primary")?.getAttribute("href")).toBe(DOWNLOADS.platforms[0].url));
    expect(document.querySelector("#downloads a.btn.primary").getAttribute("href")).toBe(DOWNLOADS.platforms[0].url);
    expect(document.getElementById("installcmd").textContent).toBe(DOWNLOADS.install_command);
  });

  it("sends an account with no devices to that category rather than to a command", async () => {
    await openCategory("devices");
    await vi.waitFor(() => expect(document.getElementById("devlist").textContent).toContain(
      "Install the bridge from Downloads, then add it with its pairing code",
    ));
    expect(document.querySelector("#devlist a").getAttribute("href")).toBe("#/account/settings/downloads");
    expect(document.getElementById("adddev")).toBeTruthy();
  });

  it("finishes without waiting on the downloads round trip", async () => {
    downloads = () => new Promise(() => {});
    await openCategory("downloads");
    expect(document.getElementById("downloads").textContent).toContain("loading…");
  });

  it("says why when the downloads route refuses", async () => {
    downloads = async () => {
      throw new Error("invite only");
    };
    await openCategory("downloads");
    await vi.waitFor(() => expect(document.getElementById("downloadserr").textContent).toBe("invite only"));
  });
});

it("dev settings withholds release installation and does not ask users to install above", async () => {
  channel.value = "dev";
  await openCategory("devices");
  await vi.waitFor(() => expect(document.getElementById("devlist").textContent).toContain("Add a source-built dev bridge"));
  expect(document.getElementById("root").textContent).not.toContain("Install the bridge");
  await openCategory("downloads");
  expect(document.getElementById("root").textContent).toContain("Build the dev bridge from reviewed source");
  expect(document.getElementById("root").textContent).not.toContain("Install the bridge");
  expect(document.querySelector("#downloads a[download]")).toBeNull();
  expect(fetchDownloads).not.toHaveBeenCalled();
});
