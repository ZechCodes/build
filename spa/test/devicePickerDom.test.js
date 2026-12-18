// @vitest-environment jsdom
// The nav device picker: which machines the inbox shows, and the way to each
// machine's own settings page.
//
// It is a filter and nothing more. Picking a device narrows three lists on this
// browser; it does not move where creation goes, it opens no session and it
// leaves the reader exactly where they were standing.
import { beforeEach, describe, expect, it, vi } from "vitest";
const { App, go } = vi.hoisted(() => ({ App: {}, go: vi.fn() }));
vi.mock("../src/appState.js", async () => ({ App: (await import("../src/app.js")).App }));
vi.mock("../src/app.js", () => ({ App, go, DEVICE_FILTER_KEY: "build.deviceFilter" }));
vi.mock("../src/api.js", () => ({ fetchDevices: vi.fn() }));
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
import { initDevicePicker, markNothingAnswers, paintDevicePicker } from "../src/devices.js";
import { rememberDeviceFilter, resetDeviceFilterCache } from "../src/core/deviceFilter.js";
import { disposeLayout, initLayout, setPanelOpen } from "../src/core/layoutController.js";
import { nothingAnswersMark } from "../src/core/text.js";
import {
  adoptBridgeSelection, adoptDeviceSession, contextFor, knownDeviceContext, resetDeviceContexts, setContextOffline,
} from "../src/core/deviceContexts.js";
import { resetUsageLimits, setUsageLimitsForTest as setUsageLimits } from "../src/core/usageLimits.js";
import { clearMemoryCacheRecords } from "./memoryCache.js";

const choices = () => [...document.querySelectorAll(".device-picker-choice")];
const labelOf = (button) => button.querySelector("span").textContent;
const toggleLabel = () => document.querySelector(".device-picker-toggle > span").textContent;

beforeEach(() => {
  vi.clearAllMocks();
  go.mockReturnValue(true);
  document.body.className = "";
  localStorage.clear();
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
  document.body.innerHTML = '<div id="devpick"></div>';
  Object.assign(App, { gated: false, deviceFilter: null, selectedDeviceId: "a", devices: [
    { id: "a", name: "Laptop", status: "online" }, { id: "b", name: "Desktop", status: "offline" },
  ] });
  resetDeviceContexts();
  resetUsageLimits();
  clearMemoryCacheRecords();
  resetDeviceFilterCache();
  markNothingAnswers(false);
  initDevicePicker();
  paintDevicePicker();
});

/** The mark the picker wears while nothing the account has can answer. */
const offlineMark = () => document.querySelector(".device-picker-unreachable");

/** A paired device this client has open. */
const deviceAnswering = (deviceId) =>
  adoptDeviceSession({ deviceId, call: async () => ({}), close: () => {}, peer: () => {}, onCarrier: () => {} });

describe("custom device picker", () => {
  it("reveals device settings by putting the floating panel away on a phone", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 });
    await initLayout();
    try {
      setPanelOpen(true);
      expect(document.body.classList.contains("panel-open")).toBe(true);
      document.querySelector(".device-picker-toggle").click();
      document.querySelector('[data-settings-device="a"]').click();
      expect(go).toHaveBeenCalledWith({ name: "device", id: "a" });
      expect(document.body.classList.contains("panel-open")).toBe(false);
    } finally {
      disposeLayout();
    }
  });
  it("keeps an online device's cog routing to settings", () => {
    document.querySelector(".device-picker-toggle").click();
    document.querySelector('[data-settings-device="a"]').click();
    expect(go).toHaveBeenCalledWith({ name: "device", id: "a" });
    expect(App.deviceFilter).toBe(null);
    expect(document.querySelector(".device-picker-menu").hidden).toBe(true);
  });
  it('offers an "All devices" row, first and pressed while nothing is filtered', () => {
    document.querySelector(".device-picker-toggle").click();
    expect(choices().map(labelOf)).toEqual(["All devices", "Laptop", "Desktop"]);
    expect(choices()[0].dataset.filterDevice).toBe("");
    expect(choices().map((button) => button.getAttribute("aria-pressed"))).toEqual(["true", "false", "false"]);
    expect(toggleLabel()).toBe("All devices");
    // The account's own rows keep their way to that machine's settings; the
    // all-devices row is about no machine, so it has no cog.
    expect(choices()[0].closest(".device-picker-row").querySelector("[data-settings-device]")).toBeNull();
  });
  it("shows an offline icon instead of a settings control, while still allowing its filter", async () => {
    document.querySelector(".device-picker-toggle").click();
    const row = choices()[2].closest(".device-picker-row");
    const offline = row.querySelector(".device-picker-offline");

    expect(row.querySelector('[data-settings-device="b"]')).toBeNull();
    expect(offline.getAttribute("aria-label")).toBe("Device offline");
    expect(offline.getAttribute("title")).toBe("Device offline");
    expect(offline.tabIndex).toBe(-1);

    choices()[2].click();
    await vi.waitFor(() => expect(App.deviceFilter).toBe("b"));
    expect(toggleLabel()).toBe("Desktop");
  });
  // The rows in the rail say why a machine cannot be asked anything; the picker
  // is the same account list and says the same word, so a bridge answering in a
  // shape this app cannot read does not read as plainly online here.
  it("says why a machine cannot be asked, in the word its rows wear", () => {
    deviceAnswering("a");
    adoptBridgeSelection(contextFor("a"), { version: "0.9.0", unsupported: "bridge" }, null);
    paintDevicePicker();
    document.querySelector(".device-picker-toggle").click();
    expect(choices().map(labelOf)).toEqual(["All devices", "Laptop (update)", "Desktop"]);
    expect(document.querySelector('[data-settings-device="a"]')).not.toBeNull();
  });

  // The account list is one read behind the session: a machine whose session
  // has dropped is away on the rail the moment it goes, so it is away here too.
  it("calls a machine away once its own session has gone, whatever the list says", () => {
    deviceAnswering("a");
    setContextOffline("a", { offline: true });
    expect(labelOf(choices()[1])).toBe("Laptop");
    expect(choices()[1].closest(".device-picker-row").querySelector('[data-settings-device="a"]')).toBeNull();
    expect(choices()[1].closest(".device-picker-row").querySelector(".device-picker-offline")).not.toBeNull();
  });

  it("restores the cog as a lost connection reconnects", () => {
    deviceAnswering("a");
    setContextOffline("a", { offline: true });
    expect(document.querySelector('[data-settings-device="a"]')).toBeNull();

    setContextOffline("a", { offline: false });
    expect(document.querySelector('[data-settings-device="a"]')).not.toBeNull();
  });

  it("keeps an open menu and its row focused when that device goes offline", async () => {
    deviceAnswering("a");
    document.querySelector(".device-picker-toggle").click();
    await vi.waitFor(() => expect(document.querySelector(".device-picker-menu").hidden).toBe(false));
    document.querySelector('[data-settings-device="a"]').focus();

    setContextOffline("a", { offline: true });

    expect(document.querySelector(".device-picker-menu").hidden).toBe(false);
    expect(document.querySelector('[data-settings-device="a"]')).toBeNull();
    expect(document.activeElement.dataset.filterDevice).toBe("a");
  });

  it("does not route a stale settings cog after the device becomes offline", () => {
    document.querySelector(".device-picker-toggle").click();
    App.devices[0].status = "offline";
    document.querySelector('[data-settings-device="a"]').click();

    expect(go).not.toHaveBeenCalled();
    expect(document.querySelector('[data-settings-device="a"]')).toBeNull();
    expect(document.querySelector(".device-picker-offline")).not.toBeNull();
  });

  it("uses the same offline icon for a blocked connection", () => {
    deviceAnswering("a");
    setContextOffline("a", { offline: true, blocked: "timeout" });

    expect(labelOf(choices()[1])).toBe("Laptop");
    expect(choices()[1].closest(".device-picker-row").querySelector(".device-picker-offline")).not.toBeNull();
  });

  // A machine the account calls online that this client has not opened yet is
  // not away: the picker says what the account list says until a context of its
  // own says otherwise.
  it("says nothing about a machine it has not opened yet", () => {
    expect(labelOf(choices()[1])).toBe("Laptop");
  });

  // A cold reload stands a page on a machine's records before it answers,
  // over a session-less context (core/surfaceContext.js). Nothing has been
  // tried yet, so the picker still says what the account list says.
  it("says nothing about a machine a page stands on before it has answered", () => {
    knownDeviceContext("a");
    paintDevicePicker();
    expect(labelOf(choices()[1])).toBe("Laptop");
    expect(document.querySelector('[data-settings-device="a"]')).not.toBeNull();
    expect(choices()[1].closest(".device-picker-row").querySelector(".device-picker-offline")).toBeNull();
  });

  it("picking a device sets the filter and does not touch selectedDeviceId", async () => {
    document.querySelector(".device-picker-toggle").click();
    document.querySelector('[data-filter-device="b"]').click();

    await vi.waitFor(() => expect(App.deviceFilter).toBe("b"));
    expect(App.selectedDeviceId).toBe("a"); // where creation goes is said elsewhere
    expect(toggleLabel()).toBe("Desktop");
    expect(document.querySelector(".device-picker-menu").hidden).toBe(true);

    document.querySelector(".device-picker-toggle").click();
    document.querySelector('[data-filter-device=""]').click();

    await vi.waitFor(() => expect(toggleLabel()).toBe("All devices"));
    expect(App.deviceFilter).toBe(null);
    expect(toggleLabel()).toBe("All devices");
  });
  it("names the device the rail is filtered to, until that device leaves the account", async () => {
    await rememberDeviceFilter("b");
    paintDevicePicker();
    expect(toggleLabel()).toBe("Desktop");

    const { fetchDevices } = await import("../src/api.js");
    fetchDevices.mockResolvedValue([{ id: "a", name: "Laptop", status: "online" }]);
    const { refreshDevices } = await import("../src/devices.js");
    await refreshDevices();

    // Filtering to a device the account no longer lists would empty the rail
    // with nothing on screen to say why.
    expect(App.deviceFilter).toBe(null);
    expect(toggleLabel()).toBe("All devices");
  });
  it("supports arrow navigation and Escape returns focus to the trigger", async () => {
    const toggle = document.querySelector(".device-picker-toggle");
    toggle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await vi.waitFor(() => expect(document.activeElement.dataset.filterDevice).toBe(""));
    expect(document.activeElement.dataset.filterDevice).toBe(""); // All devices, first
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await vi.waitFor(() => expect(document.activeElement.dataset.filterDevice).toBe("a"));
    expect(document.activeElement.dataset.filterDevice).toBe("a");
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await vi.waitFor(() => expect(document.activeElement.dataset.settingsDevice).toBe("a"));
    expect(document.activeElement.dataset.settingsDevice).toBe("a");
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(document.activeElement).toBe(toggle);
    await vi.waitFor(() => expect(toggle.getAttribute("aria-expanded")).toBe("false"));

    toggle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await vi.waitFor(() => expect(document.activeElement.dataset.filterDevice).toBe(""));
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await vi.waitFor(() => expect(document.activeElement.dataset.filterDevice).toBe("a"));
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await vi.waitFor(() => expect(document.activeElement.dataset.settingsDevice).toBe("a"));
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await vi.waitFor(() => expect(document.activeElement.dataset.filterDevice).toBe("b"));
    expect(document.activeElement.dataset.filterDevice).toBe("b");
    // Native button activation is what Enter/Space does in the browser. The
    // static offline icon is absent from this tab sequence.
    document.activeElement.click();
    await vi.waitFor(() => expect(App.deviceFilter).toBe("b"));
  });
});

// Nothing can answer, and the app is standing on its cache rather than on a
// screen that has taken the reader's page away (plan stage 6). The picker is
// where the account's machines live, so it is where that is said.
describe("the picker while no device answers", () => {
  it("wears no mark while a machine is answering", () => {
    expect(offlineMark()).toBeNull();
  });

  it("marks the account unreachable, and repaints itself to say so", () => {
    markNothingAnswers(true);
    expect(offlineMark()).not.toBeNull();
    expect(offlineMark().getAttribute("title")).toBe(nothingAnswersMark);
  });

  it("takes the mark off again when a machine answers", () => {
    markNothingAnswers(true);
    markNothingAnswers(false);
    expect(offlineMark()).toBeNull();
  });

  it("keeps the toggle saying which machines the rail is showing", () => {
    markNothingAnswers(true);
    expect(toggleLabel()).toBe("All devices");
  });
});

// Task #58: a harness out of usage on a machine says so on that machine's row
// in the picker, in the banner's own words, and the toggle wears a mark while
// any machine it stands for is limited — the way it wears the unreachable one.
describe("a device out of usage", () => {
  const limit = (minutes) => ({
    harness: "claude_adk",
    since: new Date().toISOString(),
    resets_at: new Date(Date.now() + minutes * 60_000).toISOString(),
    said: "You've hit your session limit · resets 6:20pm (America/New_York)",
  });
  const limitLine = (deviceId) => document.querySelector(`.device-picker-limit[data-limit-device="${deviceId}"]`);
  const limitMark = () => document.querySelector(".device-picker-limited");

  it("says so under that machine's row, and marks the toggle", async () => {
    setUsageLimits("a", [limit(34)]);
    document.querySelector(".device-picker-toggle").click();
    expect(limitLine("a").textContent).toBe("Claude session limit reached · resets in 34 min");
    expect(limitLine("b")).toBeNull();
    expect(limitMark().getAttribute("aria-label")).toBe("Laptop: Claude session limit reached · resets in 34 min");
    expect(limitMark().getAttribute("title")).toBe(limitMark().getAttribute("aria-label"));
    await vi.waitFor(() => expect(document.querySelector(".device-picker-menu").hidden).toBe(false));
  });

  it("marks the toggle only for the machines it stands for", async () => {
    setUsageLimits("a", [limit(34)]);
    await rememberDeviceFilter("b");
    paintDevicePicker();
    expect(limitMark()).toBeNull();
    await rememberDeviceFilter("a");
    paintDevicePicker();
    expect(limitMark()).not.toBeNull();
  });

  it("goes when the bridge clears it", () => {
    setUsageLimits("a", [limit(34)]);
    expect(limitMark()).not.toBeNull();
    setUsageLimits("a", []);
    expect(limitMark()).toBeNull();
    document.querySelector(".device-picker-toggle").click();
    expect(limitLine("a")).toBeNull();
  });

  it("counts down with the banner, a minute at a time", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.parse("2026-09-20T21:46:00Z"));
      setUsageLimits("a", [{ ...limit(0), resets_at: "2026-09-20T22:20:00Z" }]);
      expect(limitMark().getAttribute("title")).toBe("Laptop: Claude session limit reached · resets in 34 min");
      vi.advanceTimersByTime(60_000);
      expect(limitMark().getAttribute("title")).toBe("Laptop: Claude session limit reached · resets in 33 min");
    } finally {
      vi.useRealTimers();
    }
  });
});
