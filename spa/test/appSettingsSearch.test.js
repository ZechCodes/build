import { describe, expect, it } from "vitest";
import { APP_SETTINGS_CATEGORIES } from "../src/core/appSettingsRoute.js";
import { appSettingsEntries, searchAppSettings } from "../src/core/appSettingsSearch.js";

const names = (query) => searchAppSettings(query).map(({ name }) => name);

describe("searching App settings", () => {
  it("finds a setting by its name, whatever the case or the word it starts at", () => {
    expect(names("FINGER")).toEqual(["Device fingerprint"]);
    expect(names("diagnostics")).toContain("Connection diagnostics");
  });

  it("finds a setting by what a person might call it", () => {
    expect(names("dark")).toEqual(["Appearance"]);
    expect(names("log out")).toContain("Sign out");
    expect(names("alerts")).toEqual(["Notifications"]);
    expect(names("pair code")).toContain("Add a device");
  });

  it("needs every word, and lists matches by name first", () => {
    expect(names("dark fingerprint")).toEqual([]);
    expect(names("device")[0]).toMatch(/device/i);
    expect(names("agent").slice(0, 3)).toEqual(["Default agent", "Agent model", "Agent reasoning effort"]);
  });

  it("answers nothing for an empty or unknown search", () => {
    expect(names("   ")).toEqual([]);
    expect(names("zzz")).toEqual([]);
  });

  it("covers every category, each setting in one of them only", () => {
    const entries = appSettingsEntries();
    expect(new Set(entries.map(({ category }) => category))).toEqual(new Set(APP_SETTINGS_CATEGORIES.keys()));
    expect(new Set(entries.map(({ name }) => name)).size).toBe(entries.length);
  });
});
