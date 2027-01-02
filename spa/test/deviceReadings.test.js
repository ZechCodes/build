import { describe, expect, it } from "vitest";
import partial from "../../fixtures/api/device-metrics/partial.json";
import stale from "../../fixtures/api/device-metrics/stale.json";
import unsupported from "../../fixtures/api/device-metrics/unsupported.json";
import warming from "../../fixtures/api/device-metrics/warming-up.json";
import { agoText, deviceReadings, menuReadings, driveSizeText } from "../src/core/deviceReadings.js";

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

  it("says the temperature, its sensor limit and both clock speeds", () => {
    const reading = said({
      ...partial,
      cpu_temperature: { celsius: 48, limit_celsius: 85, sampled_at: partial.now },
      cpu_clock: { fastest_mhz: 4210, average_mhz: 875, sampled_at: partial.now },
    }, 7000);
    expect(reading.temperature).toMatchObject({ text: "48 °C", detail: "Sensor limit 85 °C", note: "" });
    expect(reading.clock).toMatchObject({ text: "4.21 GHz", detail: "Fastest core · 875 MHz average", note: "" });
    expect(reading.updated).toBe("Updated 7s ago");
  });

  it("only shows processor readings with values and keeps the reason a reading went stale", () => {
    expect(said(partial)).toMatchObject({ temperature: null, clock: null });
    const reading = said({
      ...partial,
      cpu_temperature: { celsius: 45.6, sampled_at: "2026-12-22T03:07:04Z", unavailable: "read_failed" },
      cpu_clock: { fastest_mhz: null, average_mhz: null },
    });
    expect(reading.temperature).toMatchObject({ text: "45.6 °C", detail: "", note: "Couldn’t be read · Last measured 3 min ago" });
    expect(reading.clock).toBeNull();
  });

  const drive = (label, used, available, status = "ok") => ({
    id: label, label, status, used_bytes: used, available_bytes: available, sampled_at: used === null ? null : partial.now,
  });
  const disksOf = (drives, disks = {}) => said({ ...partial, disks: { partial: false, unavailable: null, ...disks, drives } }).disk;

  it.each([["first", 0], ["last", 1]])("names the fuller of two drives that round alike when it is listed %s", (_name, place) => {
    const drives = [drive("A", 796, 204)];
    drives.splice(place, 0, drive("B", 804, 196));
    expect(disksOf(drives)).toMatchObject({ label: "B", text: "80%", note: "" });
  });

  it("says why no drive has a number", () => {
    expect(disksOf([drive("Archive", null, null, "slow")])).toEqual({ label: "Archive", text: null, note: "Drive is responding slowly" });
    expect(disksOf([drive("Archive", null, null, "unavailable")]).note).toBe("Drive unavailable");
    expect(disksOf([drive("Archive", null, null)], { unavailable: "read_failed" }).note).toBe("Not measured yet · Couldn’t be read");
    expect(disksOf([drive("A", null, null, "slow"), drive("B", null, null, "slow")])).toEqual({ label: "", text: null, note: "Drive is responding slowly" });
    expect(disksOf([], { unavailable: "unsupported" }).note).toBe("Not available on this device");
  });

  it("says what a fullest drive was not compared with", () => {
    const full = drive("System", 82, 18);
    expect(disksOf([full])).toMatchObject({ text: "82%", note: "" });
    expect(disksOf([full], { partial: true }).note).toBe("Some storage couldn’t be matched to a drive");
    expect(disksOf([full], { unavailable: "read_failed" }).note).toBe("Couldn’t be read");
    expect(disksOf([full, drive("Archive", null, null, "slow")]).note).toBe("1 other drive has no reading");
    expect(disksOf([full, drive("A", null, null), drive("B", null, null)]).note).toBe("2 other drives have no reading");
  });

  it("goes stale by age alone", () => {
    expect(said(partial, 3 * 3_600_000)).toMatchObject({ updated: "Last reading 3h ago", stale: true });
  });

  it("leaves the age of readings taken together to the one line for all of them", () => {
    const { cpu, memory, disk, drives, updated } = said(partial, 12 * 60_000);
    expect([cpu.note, memory.note, ...drives.map(({ note }) => note)]).toEqual(["", "", ""]);
    expect(disk.note).toBe("Some storage couldn’t be matched to a drive");
    expect(updated).toBe("Last reading 12 min ago");
  });

  it.each([["", 60_000], ["Last measured 13 min ago", 61_000]])("notes %j on a reading taken %i ms before the newest", (note, before) => {
    const sampled_at = new Date(Date.parse(partial.cpu.sampled_at) - before).toISOString();
    const [drive] = partial.disks.drives;
    const older = {
      cpu: { cpu: { ...partial.cpu, sampled_at } },
      memory: { memory: { ...partial.memory, sampled_at } },
      disk: { disks: { ...partial.disks, partial: false, drives: [{ ...drive, sampled_at }] } },
    };
    for (const [name, part] of Object.entries(older)) {
      const reading = said({ ...partial, ...part }, 12 * 60_000);
      expect(reading[name].note).toBe(note);
      expect(reading.updated).toBe("Last reading 12 min ago");
    }
  });

  it("keeps why a number could not be read again beside how old it is", () => {
    expect(said(stale).cpu.note).toBe("Couldn’t be read · Last measured 2 min ago");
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

describe("cached menu readings", () => {
  it.each([
    [300_000, null], [300_001, "No updates for 5 minutes"], [360_000, "No updates for 6 minutes"],
    [3600_000, "No updates for 1 hour"], [10800_000, "No updates for 3 hours"],
    [86400_000, "No updates for 1 day"], [172800_000, "No updates for 2 days"],
  ])("uses the newest sample age of %i ms even after a bridge downgrade", (age, message) => {
    // All samples were already a second old on arrival.
    expect(menuReadings({ reading: partial, receivedAt: at }, false, at + age - 1000).message).toBe(message);
  });
});
