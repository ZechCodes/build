import { describe, expect, it } from "vitest";
import { appSettingsRoute } from "../src/core/appSettingsRoute.js";
import {
  DEVICE_SETTINGS_CATEGORIES, deviceSettingsCategory, deviceSettingsRoute, isDeviceSettingsIndex, sameDeviceSettings,
} from "../src/core/deviceSettingsRoute.js";
import { deviceSettingsEntries, searchDeviceSettings } from "../src/core/deviceSettingsSearch.js";
import { hashFromRoute, routeFromHash } from "../src/core/router.js";

const names = (query) => searchDeviceSettings(query).map(({ name }) => name);

describe("links to a device's settings", () => {
  it("gives every category a link of its own", () => {
    for (const category of DEVICE_SETTINGS_CATEGORIES.keys()) {
      const hash = `#/device/d%201/settings/${category}`;
      expect(routeFromHash(hash)).toEqual({ name: "device", id: "d 1", section: category });
      expect(hashFromRoute(deviceSettingsRoute("d 1", category))).toBe(hash);
    }
  });

  it("keeps the link that names no category, which is the index", () => {
    expect(hashFromRoute(deviceSettingsRoute("d"))).toBe("#/device/d/settings");
    expect(isDeviceSettingsIndex(deviceSettingsRoute("d"))).toBe(true);
    expect(isDeviceSettingsIndex(deviceSettingsRoute("d", "updates"))).toBe(false);
    expect(deviceSettingsCategory(deviceSettingsRoute("d"))).toBe("general");
  });

  it("opens the first category for one nobody offers", () => {
    expect(routeFromHash("#/device/d/settings/nope")).toEqual({ name: "device", id: "d", section: "general" });
  });

  it("sends an old Transcription link to App settings, which holds it now", () => {
    expect(routeFromHash("#/device/d/settings/transcription")).toEqual(appSettingsRoute("transcription"));
  });

  it("knows one device's settings from another's", () => {
    expect(sameDeviceSettings(deviceSettingsRoute("d"), deviceSettingsRoute("d", "updates"))).toBe(true);
    expect(sameDeviceSettings(deviceSettingsRoute("d"), deviceSettingsRoute("e"))).toBe(false);
    expect(sameDeviceSettings({ name: "inbox" }, { name: "inbox" })).toBe(false);
  });
});

describe("searching a device's settings", () => {
  it("finds a setting by its name or by what a person might call it", () => {
    expect(names("rename")).toEqual(["Device label"]);
    expect(names("auto compact")).toContain("Compaction thresholds");
    expect(names("copy on write")).toContain("Work isolation");
    expect(names("unpair")).toEqual(["Deactivate device"]);
    expect(names("zzz")).toEqual([]);
  });

  it("says where Transcription went", () => {
    for (const query of ["transcription", "whisper", "recordings"]) {
      expect(searchDeviceSettings(query)).toMatchObject([{ place: "App settings › Transcription", route: appSettingsRoute("transcription") }]);
    }
  });

  it("covers every category, each setting in one of them only", () => {
    const entries = deviceSettingsEntries().filter(({ place }) => !place);
    expect(new Set(entries.map(({ category }) => category))).toEqual(new Set(DEVICE_SETTINGS_CATEGORIES.keys()));
    expect(new Set(entries.map(({ name }) => name)).size).toBe(entries.length);
  });
});
