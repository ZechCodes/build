import { expect, it } from "vitest";
import { startingMap } from "../src/core/voiceAgent/startingMap.js";

const loaded = { projects: [], environments: [] };
const device = (deviceId, name = deviceId) => ({ kind: "device", name, place: { deviceId } });
const environment = (deviceId, name) => ({ kind: "environment", name, place: { deviceId, environmentId: name } });
const project = (deviceId, environmentId, name, target = {}) => ({ kind: "project", name, target, place: { deviceId, environmentId, projectId: name } });
const mapOf = ({ devices = [device("beast")], environments = [], projects = [], unloaded = loaded }) =>
  startingMap({ sources: { devices, environments, projects }, unloaded });
const size = (value) => new TextEncoder().encode(JSON.stringify(value)).length;

it("nests names only, by where things live", () => {
  expect(mapOf({
    environments: [environment("beast", "Attic")],
    projects: [project("beast", "Attic", "Harbor Site"), project("beast", undefined, "Loose Ends")],
  })).toEqual({ complete: true, devices: [
    { name: "beast", environments: [{ name: "Attic", projects: ["Harbor Site"] }], projects: ["Loose Ends"] }] });
});

it("leaves archived projects out", () => {
  const { devices } = mapOf({ environments: [environment("beast", "Attic")], projects: [project("beast", "Attic", "Old", { archived: true })] });
  expect(devices[0].environments[0].projects).toEqual([]);
});

it("keeps devices and environments before projects when all of it does not fit, and says so", () => {
  const environments = Array.from({ length: 20 }, (_, index) => environment("beast", `Room ${index}`));
  const projects = Array.from({ length: 200 }, (_, index) => project("beast", "Room 1", `Made-up project ${index}`));
  const map = mapOf({ devices: [device("beast"), device("goblin")], environments, projects });
  expect(size(map)).toBeLessThanOrEqual(2048);
  expect(size(map)).toBeGreaterThan(1900);
  expect(map.complete).toBe(false);
  expect(map.devices.map(({ name }) => name)).toEqual(["beast", "goblin"]);
  expect(map.devices[0].environments).toHaveLength(20);
});

it("counts a name as long as it is once the bridge has escaped it for the model", () => {
  const projects = Array.from({ length: 60 }, (_, index) => project("beast", undefined, "<".repeat(40) + index));
  const map = mapOf({ projects });
  expect(size(map) + 5 * JSON.stringify(map).split("<").length - 5).toBeLessThanOrEqual(2048);
  expect(map.complete).toBe(false);
  expect(map.devices[0].projects.length).toBeGreaterThan(5);
});

it.each(["projects", "environments"])("is not complete while a device's %s are unknown", (kind) => {
  expect(mapOf({ unloaded: { ...loaded, [kind]: ["Goblin"] } }).complete).toBe(false);
});

it("sends only names the bridge takes: short, on one line and well formed", () => {
  const { devices: [{ name }, long] } = mapOf({ devices: [device("a", "Line\none\u0000\ud800"), device("b", "é".repeat(100))] });
  expect(name).toBe("Line one \ufffd");
  expect(size(long.name)).toBeLessThanOrEqual(66);
});
