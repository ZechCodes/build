import { describe, expect, it } from "vitest";
import partial from "../../fixtures/api/device-metrics/partial.json";
import stale from "../../fixtures/api/device-metrics/stale.json";
import unsupported from "../../fixtures/api/device-metrics/unsupported.json";
import warming from "../../fixtures/api/device-metrics/warming-up.json";
import { agoText, deviceReadings, driveSizeText } from "../src/core/deviceReadings.js";

const at = 1_000_000;
const said = (reading, later = 0, served = true) => deviceReadings({ reading, receivedAt: at }, served, at + later);

describe("a machine reading in words", () => {
  it("says each number with its unit, and how old it is", () => {
    const reading = said(partial, 7000);
    expect(reading.cpu.text).toBe("12%");
    expect(reading.memory.text).toBe("20/63 GB");
    expect(reading.fullest).toMatchObject({ label: "System drive", text: "82%", detail: "410 GB used, 90 GB free" });
    expect(reading).toMatchObject({ updated: "Updated 8s ago", stale: false });
    expect(reading.drivesNote).toBe("Some storage couldn’t be matched to a drive");
  });

  it("goes stale by age alone", () => {
    expect(said(partial, 3 * 3_600_000)).toMatchObject({ updated: "Last reading 3h ago", stale: true });
  });

  it("does not trust either clock against the other", () => {
    const skewed = { ...partial, now: "2031-01-01T00:00:05Z", cpu: { ...partial.cpu, sampled_at: "2031-01-01T00:00:01Z" } };
    expect(said(skewed).cpu.age).toBe(4000);
  });

  it.each([["warming up", warming], ["unsupported", unsupported]])("never writes a missing number as zero while %s", (_name, reading) => {
    const { cpu, memory, drives } = said(reading);
    for (const part of [cpu, memory, ...drives]) {
      if (part.percent === null) expect(part).toMatchObject({ text: null, note: expect.stringMatching(/\w/) });
    }
    expect(cpu.text).toBeNull();
  });

  it("keeps a missing drive's last size and says it is unavailable", () => {
    const drive = said(stale).drives.find(({ label }) => label === "Projects drive");
    expect(drive.text).toMatch(/%$/);
    expect(drive.note).toMatch(/^Drive unavailable/);
  });

  it("tells a bridge to update from a device not read yet", () => {
    expect(deviceReadings(null, false)).toEqual({ message: "Update the bridge to see usage" });
    expect(deviceReadings(null, true)).toEqual({ message: "No reading yet" });
    expect(deviceReadings(null, undefined)).toEqual({ message: "No reading yet" });
  });

  it("keeps the numbers of a bridge that was downgraded", () => {
    expect(said(partial, 0, false)).toMatchObject({ message: null, outdated: "Update the bridge to refresh usage" });
  });

  it("writes ages and sizes in the largest unit that reads", () => {
    expect([59_000, 60_000, 3_600_000, 86_400_000].map(agoText)).toEqual(["59s ago", "1 min ago", "1h ago", "1d ago"]);
    expect([4.25e9, 90e9, 2e12].map(driveSizeText)).toEqual(["4.3 GB", "90 GB", "2 TB"]);
  });
});
