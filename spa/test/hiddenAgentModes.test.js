import { expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { deviceSettingsEntries, searchDeviceSettings } from "../src/core/deviceSettingsSearch.js";

it("does not advertise terminal agent modes in app copy, including titles and accessible labels", () => {
  const files = readdirSync("src", { recursive: true })
    .filter((path) => /\.(?:m?js|html|css)$/.test(path))
    .map((path) => `src/${path}`);
  const matches = [];
  for (const path of ["index.html", ...files]) {
    const source = readFileSync(path, "utf8");
    if (!source.includes("TUI")) continue;
    const copy = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    if (/\bTUI\b/.test(copy)) matches.push(path);
  }
  expect(matches).toEqual([]);
});

it("does not return the removed panel in device settings search", () => {
  expect(deviceSettingsEntries().map((entry) => entry.name)).not.toContain("Agent modes");
  expect(searchDeviceSettings("tui")).toEqual([]);
});
