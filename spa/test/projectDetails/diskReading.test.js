import { describe, expect, it } from "vitest";
import { mergeDiskReading } from "../../src/core/projectDetails/diskReading.js";

const item = (id, bytes, status = "ok", measured_at = "2026-12-22T10:00:00Z") => ({ id, status, bytes, measured_at });
const measured = (items, extra = {}) => ({
  measured_at: "2026-12-22T10:00:00Z", partial: false, drive_unavailable: false, shared: [], items,
  total_bytes: items.reduce((sum, one) => sum + (one.bytes || 0), 0), ...extra,
});

describe("the disk reading a browser keeps", () => {
  it("keeps the dated measurement after the bridge restarts with none", () => {
    const held = { state: "measuring", measurement: measured([item("a", 10)]) };
    expect(mergeDiskReading(held, { state: "idle", measurement: null })).toEqual({ state: "idle", measurement: held.measurement });
  });

  it("holds nothing before the first measurement", () => {
    expect(mergeDiskReading(undefined, { state: "idle", measurement: null })).toEqual({ state: "idle", measurement: null });
  });

  it("carries a size the bridge no longer has, dated, into a partial total", () => {
    const held = { measurement: measured([item("a", 10, "ok", "2026-12-01T00:00:00Z"), item("b", 5)]) };
    const answer = { state: "idle", measurement: measured([item("a", null, "drive_unavailable", null), item("b", 7)], { partial: true }) };
    const { measurement } = mergeDiskReading(held, answer);
    expect(measurement.items[0]).toEqual(item("a", 10, "drive_unavailable", "2026-12-01T00:00:00Z"));
    expect(measurement).toMatchObject({ total_bytes: 17, partial: true });
  });

  it("lets a new size replace the old, and forgets a place that is gone", () => {
    const held = { measurement: measured([item("a", 10), item("gone", 90)]) };
    const next = measured([item("a", 0)]);
    expect(mergeDiskReading(held, { state: "idle", measurement: next }).measurement).toEqual(next);
  });

  it("keeps shared sizes out of the total", () => {
    const held = { measurement: measured([], { shared: [item("s", 40)] }) };
    const { measurement } = mergeDiskReading(held, { state: "idle", measurement: measured([item("a", 1)], { shared: [item("s", null, "unavailable", null)] }) });
    expect(measurement.shared[0].bytes).toBe(40);
    expect(measurement.total_bytes).toBe(1);
  });
});
