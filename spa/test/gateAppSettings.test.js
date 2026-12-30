// @vitest-environment jsdom
// App settings needs no device, so an account with none, or with every one of
// them away, can still open it over the screen that waits for one.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { trackAppListeners } from "./appListeners.js";
import { downloadsPayload } from "./downloadsFixture.js";
import { expectToolbarStopped } from "./stoppedToolbar.js";

const account = vi.hoisted(() => ({ devices: [], open: null }));
vi.mock("../src/api.js", async (original) => ({
  ...await original(),
  fetchDevices: async () => account.devices,
  fetchDownloads: async () => downloadsPayload(),
}));
vi.mock("../src/connection.js", async (original) => ({
  ...await original(),
  openDeviceSessions: () => ({ first: account.open(), settled: Promise.resolve([]) }),
}));
vi.mock("../src/core/cacheSync.js", () => ({
  warmInboxThread: vi.fn(),
  startCacheSync: () => {}, stopCacheSync: () => {}, routeChanged: () => {}, subscribeConnectionSync: () => () => {},
}));

const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const studio = { id: "studio", name: "Studio", fingerprint: "AABB", status: "offline" };
const settings = (section) => ({ name: "account", page: "settings", ...(section && { section }) });

let App;
let go;
let boot;
let writeDevices;
const find = (selector) => document.querySelector(selector);
const heading = () => find("#app-settings-heading")?.textContent;
const deviceHeading = () => find("#device-settings-heading")?.textContent;

let stopListening;
let stopRouter;

beforeEach(async () => {
  stopListening = trackAppListeners();
  vi.resetModules();
  vi.stubGlobal("BroadcastChannel", undefined);
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  localStorage.clear();
  document.body.className = "";
  document.body.innerHTML = bodyHtml;
  history.replaceState(null, "", "#/inbox");
  account.devices = [];
  account.open = () => Promise.reject(new Error("nothing answers"));
  const app = await import("../src/app.js");
  ({ App, go } = app);
  const { writeCached, DEVICES_ADDRESS } = await import("../src/core/localCache.js");
  writeDevices = (devices) => writeCached(DEVICES_ADDRESS, devices);
  Object.assign(App, { devices: [], gated: true, route: { name: "inbox" }, _connecting: false, _watch: null });
  ({ boot } = await import("../src/views/gate.js"));
  stopRouter = app.initRouter();
});

afterEach(async () => {
  stopRouter();
  stopListening();
  clearInterval(App._watch);
  App._watch = null;
  App.viewDispose?.();
  await (await import("../src/core/toolbar.js")).stopToolbar();
  (await import("../src/core/taskFeed.js")).stopFeed();
  (await import("../src/core/inboxView.js")).unmountInboxList();
  await expectToolbarStopped();
  vi.unstubAllGlobals();
});

describe("App settings with no devices", () => {
  it("opens over the first-run screen and goes back to it", async () => {
    await boot();
    expect(find("#ocode")).toBeTruthy();
    await go(settings("appearance"));
    await vi.waitFor(() => expect(heading()).toBe("Appearance"));
    find("[data-settings-return]").click();
    await vi.waitFor(() => expect(find("#ocode")).toBeTruthy());
    expect(heading()).toBeUndefined();
  });

  it("opens from a cold link", async () => {
    history.replaceState(null, "", "#/account/devices");
    App.route = { name: "account", page: "devices" };
    await boot();
    await vi.waitFor(() => expect(heading()).toBe("Devices & keys"));
    expect(find("#adddev")).toBeTruthy();
  });

  it("keeps the page and its typed text once a first device is paired and answers", async () => {
    await boot();
    await go(settings("devices"));
    await vi.waitFor(() => expect(heading()).toBe("Devices & keys"));
    const field = find("#app-settings-search");
    field.value = "pair";
    account.devices = [{ ...studio, status: "online" }];
    account.open = vi.fn(async () => ({ deviceId: "studio" }));
    await writeDevices(account.devices);
    App.devices = account.devices;
    // The cached page opens first, and again once the device has answered.
    await vi.waitFor(() => {
      expect(account.open).toHaveBeenCalled();
      expect(App._connecting).toBe(false);
    });
    expect(App.gated).toBe(false);
    expect(find("#app-settings-search")).toBe(field);
    expect(field.value).toBe("pair");
    expect(document.body.classList.contains("gated")).toBe(false);
  });
});

describe("App settings with every device away", () => {
  beforeEach(async () => {
    account.devices = [studio];
    App.devices = [studio];
    App.gated = true;
  });

  it("opens an app category and the offline device's own settings", async () => {
    await writeDevices([studio]);
    await boot();
    await go(settings("diagnostics"));
    await vi.waitFor(() => expect(heading()).toBe("Diagnostics"));
    await go({ name: "device", id: "studio" });
    await vi.waitFor(() => expect(deviceHeading()).toBe("General"));
    find("[data-settings-return]").click();
    await vi.waitFor(() => expect(heading()).toBe("Diagnostics"));
    expect(deviceHeading()).toBeUndefined();
  });

  it("returns from App settings to the device over the gate's own screen", async () => {
    await writeDevices([studio]);
    await boot();
    const gateScreen = find("#root").textContent;
    await go({ name: "device", id: "studio" });
    await vi.waitFor(() => expect(find('[data-settings-scope="app"]')).toBeTruthy());
    find('[data-settings-scope="app"]').click();
    await vi.waitFor(() => expect(heading()).toBeTruthy());
    find("[data-settings-return]").click();
    await vi.waitFor(() => expect(document.activeElement).toBe(find("#device-settings-choice")));
    expect(heading()).toBeUndefined();
    expect(deviceHeading()).toBe("General");
    find("[data-settings-return]").click();
    await vi.waitFor(() => expect(location.hash).toBe("#/inbox"));
    await vi.waitFor(() => expect(find("#root").textContent).toBe(gateScreen));
  });
});
