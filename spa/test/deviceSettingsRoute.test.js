import { describe, expect, it } from "vitest";
import { appSettingsRoute } from "../src/core/appSettingsRoute.js";
import {
  DEVICE_SETTINGS_CATEGORIES, deviceProjectSettingsRoute, deviceProjectsRoute, deviceSettingsCategory, deviceSettingsRoute,
  isDeviceSettingsIndex, openDeviceProject, sameDeviceProject, sameDeviceSettings,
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

describe("links to a project inside a device's settings", () => {
  const project = deviceProjectSettingsRoute("d 1", "p/1");
  const sources = deviceProjectSettingsRoute("d 1", "p/1", "sources");

  it("gives the project and each of its pages a link that reads back the same", () => {
    expect(hashFromRoute(project)).toBe("#/device/d%201/settings/projects/p%2F1");
    expect(hashFromRoute(sources)).toBe("#/device/d%201/settings/projects/p%2F1/sources");
    for (const route of [project, sources]) expect(routeFromHash(hashFromRoute(route))).toEqual(route);
  });

  it("names General by the project alone, and opens it for a page nobody offers", () => {
    expect(deviceProjectSettingsRoute("d 1", "p/1", "general")).toEqual(project);
    expect(routeFromHash("#/device/d%201/settings/projects/p%2F1/general")).toEqual(project);
    expect(routeFromHash("#/device/d%201/settings/projects/p%2F1/nope")).toEqual(project);
  });

  it("stays in the Projects category, whose own link names no project", () => {
    expect(deviceSettingsCategory(sources)).toBe("projects");
    expect(isDeviceSettingsIndex(sources)).toBe(false);
    expect(openDeviceProject(sources)).toEqual({ projectId: "p/1", page: "sources" });
    expect(openDeviceProject(project)).toEqual({ projectId: "p/1", page: "general" });
    expect(openDeviceProject(deviceProjectsRoute("d 1"))).toBeNull();
    expect(routeFromHash("#/device/d/settings/agents/p1")).toEqual({ name: "device", id: "d", section: "agents" });
  });

  it("knows one project from another, and from the same id on another device", () => {
    expect(sameDeviceProject(project, sources)).toBe(true);
    expect(sameDeviceProject(project, deviceProjectSettingsRoute("d 1", "p2"))).toBe(false);
    expect(sameDeviceProject(project, deviceProjectSettingsRoute("d2", "p/1"))).toBe(false);
    expect(sameDeviceProject(deviceProjectsRoute("d"), deviceProjectsRoute("d"))).toBe(false);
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

  it.each(["project builder", "project agent"])("finds Project Builder settings for %s", (query) => {
    expect(searchDeviceSettings(query)).toContainEqual(expect.objectContaining({
      category: "project-agent", name: "Project Builder",
    }));
  });

  it("says where Transcription went", () => {
    for (const query of ["transcription", "whisper", "recordings"]) {
      expect(searchDeviceSettings(query)).toMatchObject([{ trail: "App settings", place: "Transcription", route: appSettingsRoute("transcription") }]);
    }
  });

  it("covers every category, each setting in one of them only", () => {
    const entries = deviceSettingsEntries().filter(({ place }) => !place);
    expect(new Set(entries.map(({ category }) => category))).toEqual(new Set(DEVICE_SETTINGS_CATEGORIES.keys()));
    expect(new Set(entries.map(({ name }) => name)).size).toBe(entries.length);
  });
});
