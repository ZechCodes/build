import { expect, it } from "vitest";
import { activeFilterCount, deviceChoices, keptFilters, noFilters, projectChoices, withFilter } from "../src/core/inboxFilters.js";

const projects = [{ key: "a/build", deviceId: "a" }, { key: "b/notes", deviceId: "b" }];

it("combines, counts and clears the three filters", () => {
  let filters = noFilters();
  expect(activeFilterCount(filters)).toBe(0);
  filters = withFilter(withFilter(filters, "device", "a"), "kind", "task");
  expect(filters).toEqual({ deviceId: "a", projectKey: null, kind: "task" });
  expect(activeFilterCount(filters)).toBe(2);
  expect(activeFilterCount(withFilter(filters, "kind", ""))).toBe(1);
});

it("offers only the chosen device's projects and drops a project it no longer offers", () => {
  expect(projectChoices(projects, null)).toHaveLength(2);
  expect(projectChoices(projects, "b").map((project) => project.key)).toEqual(["b/notes"]);
  const chosen = { deviceId: null, projectKey: "a/build", kind: null };
  expect(keptFilters(chosen, projects)).toBe(chosen);
  expect(keptFilters({ ...chosen, deviceId: "b" }, projects).projectKey).toBeNull();
  expect(keptFilters({ ...chosen, projectKey: "gone" }, projects).projectKey).toBeNull();
});

it("offers the devices that hold a project, by name, and keeps a chosen device that holds none", () => {
  const devices = [{ id: "b", name: "Laptop" }, { id: "a", name: "Server" }, { id: "c", name: "Spare" }];
  expect(deviceChoices(projects, devices)).toEqual([{ id: "b", name: "Laptop" }, { id: "a", name: "Server" }]);
  expect(deviceChoices(projects, devices, "c").map((device) => device.id)).toEqual(["b", "a", "c"]);
  expect(deviceChoices(projects, [], "a")).toEqual([{ id: "a", name: "a" }, { id: "b", name: "b" }]);
});
