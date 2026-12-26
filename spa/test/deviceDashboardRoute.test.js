import { describe, expect, it } from "vitest";
import { hashFromRoute, routeFromHash } from "../src/core/router.js";

const round = (hash) => hashFromRoute(routeFromHash(hash));

describe("a device's dashboard links", () => {
  it("names the overview and keeps a chosen range", () => {
    expect(routeFromHash("#/device/d%201/overview")).toEqual({ name: "deviceDashboard", id: "d 1", page: "overview" });
    expect(routeFromHash("#/device/d/overview?range=7d")).toEqual({ name: "deviceDashboard", id: "d", page: "overview", range: "7d" });
    expect(round("#/device/d%201/overview?range=7d")).toBe("#/device/d%201/overview?range=7d");
  });

  it("drops a range nobody offers", () => {
    expect(round("#/device/d/overview?range=2y")).toBe("#/device/d/overview");
  });

  it("names one project and keeps a chosen day", () => {
    expect(routeFromHash("#/device/d/projects/proj-1?day=2026-12-21")).toEqual({
      name: "deviceDashboard", id: "d", page: "project", project: "proj-1", day: "2026-12-21",
    });
    expect(round("#/device/d/projects/proj%2F1?day=2026-12-21")).toBe("#/device/d/projects/proj%2F1?day=2026-12-21");
  });

  it.each(["2026-02-30", "yesterday", "2026-1-2"])("drops the impossible day %s", (day) => {
    expect(round(`#/device/d/projects/p?day=${day}`)).toBe("#/device/d/projects/p");
  });

  it("opens the device's projects for a projects link that names none", () => {
    expect(round("#/device/d/projects")).toBe("#/device/d/settings/projects");
  });

  it.each(["#/device/d", "#/device/d/settings", "#/device/d/anything"])("leaves %s on device settings", (hash) => {
    expect(routeFromHash(hash)).toEqual({ name: "device", id: "d" });
  });

  it("leaves project work links alone", () => {
    expect(routeFromHash("#/device/d/project/p")).toMatchObject({ name: "project", deviceId: "d", projectId: "p" });
  });
});
