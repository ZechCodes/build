// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const { App, go } = vi.hoisted(() => ({ App: {}, go: vi.fn() }));
vi.mock("../src/appState.js", async () => ({ App: (await import("../src/app.js")).App }));
vi.mock("../src/app.js", () => ({ App, go, DEVICE_FILTER_KEY: "build.deviceFilter" }));
vi.mock("../src/api.js", () => ({ fetchDevices: vi.fn(), fetchAccountUsage: vi.fn() }));
vi.mock("../src/core/localCache.js", () => import("./memoryCache.js"));
vi.mock("../src/core/localUiStore.js", () => import("./memoryUiStore.js"));
vi.mock("../src/connection.js", () => ({
  chooseDeviceTransport: async () => null,
  syncDeviceRecoveryPresence: vi.fn(), deviceRecoverySnapshot: () => [], onDeviceRecoveryChanged: () => () => {},
  // The wake listeners the gate arms and disarms (#60).
  watchForWake: vi.fn(), stopWatchingForWake: vi.fn(),
  chooseCreationDevice: () => {},
  retireDevice: () => {},
  openDeviceSessions: vi.fn(),
  syncHome: vi.fn(),
  goOffline: vi.fn(),
  deviceWentAway: vi.fn(),
  connectDevice: vi.fn(async () => null),
  forgetHomeFollow: vi.fn(),
  forgetSecurityStops: vi.fn(),
  forgetRendezvousSockets: vi.fn(),
  securityStopText: () => "",
  openDeviceSettingsSession: vi.fn(),
}));
vi.mock("../src/core/inboxView.js", () => ({ inboxListRouteChanged: vi.fn(), mountInboxList: vi.fn(), setInboxView: vi.fn() }));
import { markNothingAnswers, mountConnectionStatus, unmountConnectionStatus } from "../src/connectionStatus.js";
import { mountDeviceFilterCache, rememberDeviceFilter, resetDeviceFilterCache } from "../src/core/deviceFilter.js";
import { disposeLayout, initLayout, setPanelOpen } from "../src/core/layoutController.js";
import { nothingAnswersMark } from "../src/core/text.js";
import {
  adoptBridgeSelection, adoptDeviceSession, contextFor, knownDeviceContext, resetDeviceContexts, setContextOffline,
} from "../src/core/deviceContexts.js";
import { resetUsageLimits, setUsageLimitsForTest as setUsageLimits } from "../src/core/usageLimits.js";
import { clearMemoryCacheRecords } from "./memoryCache.js";
import { writeDeviceMetrics } from "../src/core/deviceMetrics.js";
import { rememberDeviceMethodSupport } from "../src/core/deviceMethodSupport.js";
import reading from "../../fixtures/api/device-metrics/partial.json";
import unsupported from "../../fixtures/api/device-metrics/unsupported.json";

const icon = () => document.querySelector(".connection-status");
const menu = () => document.querySelector(".connection-menu");
const row = (id) => menu().querySelector(`[data-device="${id}"]`);
const cog = (id) => row(id)?.querySelector("[data-settings-device]");
const press = async () => {
  icon().click();
  await vi.waitFor(() => expect(menu().hidden).toBe(false));
};
const deviceAnswering = (deviceId) =>
  adoptDeviceSession({ deviceId, call: async () => ({}), close: () => {}, peer: () => {}, onCarrier: () => {} });

beforeEach(async () => {
  vi.clearAllMocks();
  go.mockReturnValue(true);
  document.body.className = "";
  localStorage.clear();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
  document.body.innerHTML = '<div id="connection-status" hidden></div>';
  Object.assign(App, { gated: false, deviceFilter: [], selectedDeviceId: "a", devices: [
    { id: "a", name: "Laptop", status: "online" }, { id: "b", name: "Desktop", status: "offline" },
  ] });
  resetDeviceContexts();
  resetUsageLimits();
  clearMemoryCacheRecords();
  resetDeviceFilterCache();
  await mountDeviceFilterCache();
  mountConnectionStatus();
});

afterEach(() => {
  unmountConnectionStatus();
  document.head.querySelector('meta[name="build-account-id"]')?.remove();
  resetDeviceFilterCache();
  disposeLayout();
});

describe("device settings in the connection menu", () => {
  it("opens the matching device and puts the floating inbox away", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    await initLayout();
    setPanelOpen(true);
    expect(document.body.classList.contains("panel-open")).toBe(true);
    await rememberDeviceFilter(["b"]);
    await press();
    cog("a").click();
    expect(go).toHaveBeenCalledWith({ name: "device", id: "a" });
    expect(document.body.classList.contains("panel-open")).toBe(false);
    await vi.waitFor(() => expect(menu().hidden).toBe(true));
    expect(App.deviceFilter).toEqual(["b"]);
    expect(App.selectedDeviceId).toBe("a");
  });

  it("offers settings for a device the account lists as offline", async () => {
    expect(row("b").querySelector(".md").textContent).toBe("Offline");
    await press();
    cog("b").click();
    expect(go).toHaveBeenCalledWith({ name: "device", id: "b" });
  });

  it("offers settings to an update-only bridge and to an online device without a session", () => {
    knownDeviceContext("a");
    expect(cog("a")).not.toBeNull();
    deviceAnswering("a");
    adoptBridgeSelection(contextFor("a"), { unsupported: "bridge" });
    expect(row("a").querySelector(".md").textContent).toBe("Update required");
    expect(cog("a")).not.toBeNull();
  });

  it("keeps focus on a cog when its device goes offline", async () => {
    deviceAnswering("a");
    await press();
    cog("a").focus();
    setContextOffline("a", { offline: true, blocked: "timeout" });
    expect(row("a").querySelector(".md").textContent).toBe("Offline");
    expect(document.activeElement).toBe(cog("a"));
  });
});

describe("machine readings in the connection menu", () => {
  const overview = (id) => row(id).querySelector("[data-device-overview]");
  const readings = (id) => row(id).querySelector(".connection-device-readings").textContent;
  const answering = async (deviceId, call) => {
    adoptDeviceSession({ deviceId, call, close: () => {}, peer: () => {}, onCarrier: () => {} });
    await rememberDeviceMethodSupport(deviceId, ["device.metrics"]);
  };

  it("shows the cached reading of a device that is away, and names its fullest drive", async () => {
    await writeDeviceMetrics("b", reading);
    await vi.waitFor(() => expect(readings("b")).toContain("CPU 12%"));
    expect(readings("b")).toMatch(/Mem 20\/\d+ GB/);
    expect(readings("b")).toContain("Disk 82% System drive");
    expect(readings("b")).not.toContain("Updated");
    expect(readings("a")).toBe("No reading yet");
  });

  it("groups rounded values with accessible details and hides the icons", async () => {
    await writeDeviceMetrics("b", {
      ...reading,
      cpu_temperature: { celsius: 72.8, sampled_at: reading.now },
      cpu_clock: { fastest_mhz: 3290, average_mhz: 2850, sampled_at: reading.now },
    });
    const groups = () => [...row("b").querySelectorAll(".connection-reading-values [title]")];
    await vi.waitFor(() => expect(groups()).toHaveLength(3));
    expect(groups().map((group) => group.querySelector("[aria-hidden]").textContent.trim()))
      .toEqual(["12% 73° 3.3 GHz", "20/63 GB", "82%"]);
    expect(groups()[0].title).toContain("72.8 °C");
    expect(groups()[0].title).toContain("3.29 GHz fastest · 2.85 GHz average");
    for (const group of groups()) {
      expect(group.querySelector(".sr-only").textContent).toBe(group.title);
      expect(group.querySelector("[aria-hidden=true] svg")).not.toBeNull();
    }
  });

  it("replaces a cached reading as it expires while open, even after a downgrade", async () => {
    await rememberDeviceMethodSupport("b", []);
    await writeDeviceMetrics("b", reading);
    await vi.waitFor(() => expect(readings("b")).toContain("CPU 12%"));
    await press();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 6 * 60_000);
      await vi.waitFor(() => expect(readings("b")).toBe("No updates for 6 minutes"), { timeout: 3000 });
    } finally {
      vi.useRealTimers();
    }
  });

  const unread = (status) => ({ id: "drv_archive", label: "Archive", status, used_bytes: null, available_bytes: null, sampled_at: null });
  const withDisks = (disks) => ({ ...reading, disks: { ...reading.disks, partial: false, ...disks } });

  it.each([["slow", "Drive is responding slowly"], ["unavailable", "Drive unavailable"]])(
    "says why its only drive has no number beside a fresh processor reading while %s", async (status, why) => {
      await writeDeviceMetrics("b", withDisks({ drives: [unread(status)] }));
      await vi.waitFor(() => expect(readings("b")).toContain("CPU 12%"));
      expect(readings("b")).toContain(`Disk — Archive ${why}`);
      expect(readings("b")).not.toContain("Updated");
    });

  it.each([
    ["storage without a drive", reading, "Some storage couldn’t be matched to a drive"],
    ["a list that couldn’t be read again", withDisks({ unavailable: "read_failed" }), "Couldn’t be read"],
    ["a drive without a reading", withDisks({ drives: [...reading.disks.drives, unread("slow")] }), "1 other drive has no reading"],
  ])("keeps the fullest drive and says it is incomplete with %s", async (_name, value, why) => {
    await writeDeviceMetrics("b", value);
    await vi.waitFor(() => expect(readings("b")).toContain(`Disk 82% System drive ${why}`));
  });

  it("asks only while it is open", async () => {
    const call = vi.fn(async () => reading);
    await answering("a", call);
    const asked = () => call.mock.calls.filter(([method]) => method === "device.metrics").length;
    expect(asked()).toBe(0);
    await press();
    await vi.waitFor(() => expect(readings("a")).toContain("CPU 12%"));
    expect(asked()).toBe(1);
  });

  it("gives each empty group a reason and tells an old bridge what it needs", async () => {
    await writeDeviceMetrics("a", unsupported);
    await rememberDeviceMethodSupport("b", []);
    const groups = () => [...row("a").querySelectorAll(".connection-reading-values [title]")];
    await vi.waitFor(() => expect(groups()).toHaveLength(3));
    for (const group of groups()) {
      expect(group.title).toContain("Not available on this device");
      expect(group.querySelector("[aria-hidden]").textContent.trim()).toBe("—");
    }
    await vi.waitFor(() => expect(readings("b")).toBe("Update the bridge to see usage"));
  });

  it("opens the device's overview, and leaves a press for a new tab to the browser", async () => {
    await press();
    expect(overview("b").getAttribute("href")).toBe("#/device/b/overview");
    const elsewhere = new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true });
    overview("b").dispatchEvent(elsewhere);
    expect(elsewhere.defaultPrevented).toBe(false);
    expect(go).not.toHaveBeenCalled();
    overview("b").click();
    expect(go).toHaveBeenCalledWith({ name: "deviceDashboard", id: "b", page: "overview" });
  });

  it("keeps focus on the link while its readings change", async () => {
    await press();
    const link = overview("a");
    link.focus();
    await writeDeviceMetrics("a", reading);
    await vi.waitFor(() => expect(readings("a")).toContain("CPU 12%"));
    expect(document.activeElement).toBe(link);
  });
});

describe("App settings in the connection menu", () => {
  const appSettings = () => menu().querySelector('[data-app-settings=""]');
  const arrow = (key) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));

  it("puts the single Insights button first in the keyboard order, ahead of the devices", async () => {
    const { fetchAccountUsage } = await import("../src/api.js");
    fetchAccountUsage.mockResolvedValue({
      plan: { name: "Preview", turn_limit_bytes: 1000, tunnel_limit: 3 },
      turn: { egress_bytes: 500 }, tunnels: { count: 1 },
    });
    document.head.insertAdjacentHTML("beforeend", '<meta name="build-account-id" content="aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee">');
    mountConnectionStatus();
    await press();
    const insights = () => menu().querySelector('[data-app-settings="insights"]');
    await vi.waitFor(() => expect(insights()).not.toBeNull());
    expect(menu().querySelector("button, a")).toBe(insights());
    expect(menu().lastElementChild).toBe(appSettings());
    icon().focus();
    arrow("Home");
    expect(document.activeElement).toBe(insights());
    arrow("ArrowDown");
    expect(document.activeElement).toBe(row("a").querySelector("[data-device-overview]"));
    insights().click();
    expect(go).toHaveBeenCalledWith({ name: "account", page: "settings", section: "insights" });
  });

  it("is the last row, and opens App settings with the ring as the way back", async () => {
    await press();
    expect(menu().lastElementChild).toBe(appSettings());
    appSettings().click();
    expect(go).toHaveBeenCalledWith({ name: "account", page: "settings" });
    expect(document.activeElement).toBe(icon());
    expect(icon().id).not.toBe("");
    await vi.waitFor(() => expect(menu().hidden).toBe(true));
  });

  it("opens with no devices at all", async () => {
    App.devices = [];
    mountConnectionStatus();
    expect(document.querySelector("#connection-status").hidden).toBe(false);
    await press();
    expect(menu().textContent).toContain("No paired devices");
    appSettings().click();
    expect(go).toHaveBeenCalledWith({ name: "account", page: "settings" });
  });

  it("is reached with the arrow keys and keeps focus through a repaint", async () => {
    await press();
    icon().focus();
    arrow("End");
    await vi.waitFor(() => expect(document.activeElement).toBe(appSettings()));
    deviceAnswering("a");
    expect(document.activeElement).toBe(appSettings());
    arrow("ArrowUp");
    await vi.waitFor(() => expect(document.activeElement).toBe(cog("b")));
  });
});

it("remembers the filter independently and clears it if ownership is removed", async () => {
  await rememberDeviceFilter(["b"]);
  resetDeviceFilterCache();
  App.deviceFilter = [];
  await mountDeviceFilterCache();
  expect(App.deviceFilter).toEqual(["b"]);
  expect(App.selectedDeviceId).toBe("a");

  const { fetchDevices } = await import("../src/api.js");
  fetchDevices.mockResolvedValue([{ id: "a", name: "Laptop", status: "online" }]);
  const { refreshDevices } = await import("../src/devices.js");
  await refreshDevices();
  expect(App.deviceFilter).toEqual([]);
});

it("shows when Build is displaying cached work and clears the notice when a device answers", () => {
  const notice = () => menu().querySelector(".connection-account-offline");
  expect(notice()).toBeNull();
  markNothingAnswers(true);
  expect(notice().textContent).toBe(nothingAnswersMark);
  deviceAnswering("a");
  expect(notice()).toBeNull();
});

it("updates and clears usage limits on the affected device", () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(Date.parse("2026-09-20T21:46:00Z"));
    const limit = {
      harness: "claude_adk", since: new Date().toISOString(), resets_at: "2026-09-20T22:20:00Z",
    };
    const line = (id) => row(id).querySelector(".connection-device-limit");
    setUsageLimits("a", [limit]);
    expect(line("a").textContent).toBe("Claude session limit reached · resets in 34 min");
    expect(line("b")).toBeNull();
    vi.advanceTimersByTime(60_000);
    expect(line("a").textContent).toBe("Claude session limit reached · resets in 33 min");
    setUsageLimits("a", []);
    expect(line("a")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
