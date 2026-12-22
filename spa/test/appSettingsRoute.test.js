import { describe, expect, it } from "vitest";
import { hashFromRoute, routeFromHash } from "../src/core/router.js";
import { APP_SETTINGS_CATEGORIES, appSettingsCategory, appSettingsRoute, isAppSettingsIndex } from "../src/core/appSettingsRoute.js";

describe("App settings links", () => {
  it.each([...APP_SETTINGS_CATEGORIES.keys()])("names %s directly and reads it back", (category) => {
    const route = appSettingsRoute(category);
    expect(hashFromRoute(route)).toBe(`#/account/settings/${category}`);
    expect(routeFromHash(hashFromRoute(route))).toEqual(route);
    expect(appSettingsCategory(route)).toBe(category);
    expect(isAppSettingsIndex(route)).toBe(false);
  });

  it.each(["#/account/settings", "#/settings", "#/account", "#/account/bogus"])("opens the index at %s", (hash) => {
    const route = routeFromHash(hash);
    expect(route).toEqual({ name: "account", page: "settings" });
    expect(isAppSettingsIndex(route)).toBe(true);
    expect(appSettingsCategory(route)).toBe("account");
  });

  it.each(["devices", "environments", "archive"])("keeps the old %s link and shows its category", (page) => {
    const route = routeFromHash(`#/account/${page}`);
    expect(hashFromRoute(route)).toBe(`#/account/${page}`);
    expect(appSettingsCategory(route)).toBe(page);
    expect(isAppSettingsIndex(route)).toBe(false);
  });

  it("falls back to the first category when a link names one that does not exist", () => {
    expect(routeFromHash("#/account/settings/bogus")).toEqual(appSettingsRoute("account"));
  });
});
