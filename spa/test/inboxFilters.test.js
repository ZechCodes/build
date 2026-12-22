import { expect, it } from "vitest";
import {
  accepts, activeFilterCount, deviceChoices, keptFilters, noFilters, onlyChosen, projectChoices, sameFilters, withFilter,
} from "../src/core/inboxFilters.js";

const projects = [{ key: "a/build", deviceId: "a" }, { key: "b/notes", deviceId: "b" }, { key: "c/site", deviceId: "c" }];

it("combines, counts and clears the three filters", () => {
  let filters = noFilters();
  expect(activeFilterCount(filters)).toBe(0);
  filters = withFilter(withFilter(filters, "device", ["a", "b"]), "kind", ["task"]);
  expect(filters).toEqual({ deviceIds: ["a", "b"], projectKeys: [], kinds: ["task"] });
  // Two devices are one filter: the badge counts filters, not values.
  expect(activeFilterCount(filters)).toBe(2);
  expect(activeFilterCount(withFilter(filters, "kind", []))).toBe(1);
});

it("accepts everything until something is chosen", () => {
  expect(accepts([], "a")).toBe(true);
  expect(accepts(null, "a")).toBe(true);
  expect(accepts(["a", "b"], "b")).toBe(true);
  expect(accepts(["a", "b"], "c")).toBe(false);
});

it("names one choice only when there is exactly one", () => {
  expect(onlyChosen(null)).toBeNull();
  expect(onlyChosen([])).toBeNull();
  expect(onlyChosen(["a"])).toBe("a");
  expect(onlyChosen(["a", "b"])).toBeNull();
});

it("compares filters by what they accept, in any order", () => {
  const chosen = withFilter(noFilters(), "device", ["a", "b"]);
  expect(sameFilters(chosen, withFilter(noFilters(), "device", ["b", "a"]))).toBe(true);
  expect(sameFilters(chosen, withFilter(noFilters(), "device", ["a"]))).toBe(false);
  expect(sameFilters(chosen, withFilter(noFilters(), "project", ["a", "b"]))).toBe(false);
});

it("offers only the chosen devices' projects and drops the ones they do not offer", () => {
  expect(projectChoices(projects, [])).toHaveLength(3);
  expect(projectChoices(projects, ["b", "c"]).map((project) => project.key)).toEqual(["b/notes", "c/site"]);
  const chosen = { deviceIds: [], projectKeys: ["a/build", "b/notes"], kinds: [] };
  expect(keptFilters(chosen, projects)).toBe(chosen);
  expect(keptFilters({ ...chosen, deviceIds: ["b"] }, projects).projectKeys).toEqual(["b/notes"]);
  expect(keptFilters({ ...chosen, projectKeys: ["gone", "a/build"] }, projects).projectKeys).toEqual(["a/build"]);
});

it("offers the devices that hold a project, by name, and keeps chosen devices that hold none", () => {
  const devices = [{ id: "b", name: "Laptop" }, { id: "a", name: "Server" }, { id: "d", name: "Spare" }];
  expect(deviceChoices(projects.slice(0, 2), devices)).toEqual([{ id: "b", name: "Laptop" }, { id: "a", name: "Server" }]);
  expect(deviceChoices(projects.slice(0, 2), devices, ["d", "a"]).map((device) => device.id)).toEqual(["b", "a", "d"]);
  expect(deviceChoices(projects.slice(0, 1), [], ["d"])).toEqual([{ id: "a", name: "a" }, { id: "d", name: "d" }]);
});
