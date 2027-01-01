import { describe, expect, it } from "vitest";
import { barText, chartsOf, tableRows, valueText } from "../src/views/deviceDashboard/metricHistoryModel.js";
import { historyNotices } from "../src/views/deviceDashboard/metricHistoryNotice.js";
import { historyReply, NOW } from "./metricHistorySeed.mjs";

const HOUR = 3_600_000;
const held = (reply, more) => ({ reply, problem: "", savedAt: NOW, ...more });

describe("the history charts of a reply", () => {
  it("keeps a bar for every span and leaves the ones never read empty", () => {
    const [cpu] = chartsOf(historyReply());
    const gap = cpu.bars.filter((bar) => bar.start >= NOW - 18 * HOUR && bar.start < NOW - 15 * HOUR);
    expect(gap).toHaveLength(12);
    expect(gap.every((bar) => bar.point === null)).toBe(true);
    expect(barText(cpu, gap[0])).toMatch(/: no readings$/);
    expect(cpu.bars[0].point.average).toBe(40);
    // The range ends now, so no bar starts there to look like a gap.
    expect(cpu.bars).toHaveLength(96);
  });

  describe("when the range ends exactly where a bar starts", () => {
    const hourTo = (points) => {
      const reply = historyReply({ range: "1h" });
      const to = Date.parse("2026-12-22T12:00:00Z");
      const iso = (at) => new Date(at).toISOString();
      const point = (at, value) => ({
        start: iso(at), first_sampled_at: iso(at), last_sampled_at: iso(at),
        average: value, maximum: value, samples: 1, total_bytes: null,
      });
      return {
        ...reply, now: iso(to), to: iso(to), from: iso(to - HOUR),
        series: [{
          ...reply.series[0], bucket_seconds: 60, last_sampled_at: iso(to),
          points: points.map(([before, value]) => point(to - before, value)),
        }],
      };
    };

    it("shows the reading taken at that moment in the chart, summary and table", () => {
      const [cpu] = chartsOf(hourTo([[0, 75]]));
      expect(cpu.summary).toBe("Average 75%, highest 75%");
      expect(cpu.bars).toHaveLength(61);
      expect(barText(cpu, cpu.bars.at(-1))).toMatch(/: average 75%, highest 75%, 1 reading$/);
      expect(tableRows(cpu).map(({ cells }) => cells)).toEqual([null, ["75%", "75%", "1"]]);
    });

    it("adds no empty bar there when nothing was read", () => {
      const [cpu] = chartsOf(hourTo([[60_000, 40]]));
      expect(cpu.summary).toBe("Average 40%, highest 40%");
      expect(cpu.bars).toHaveLength(60);
      expect(tableRows(cpu).map(({ cells }) => cells)).toEqual([null, ["40%", "40%", "1"]]);
    });
  });

  it("says the average, the highest and how many readings a bar holds", () => {
    const [cpu] = chartsOf(historyReply());
    expect(barText(cpu, cpu.bars[0])).toMatch(/: average 40%, highest 50%, 180 readings$/);
  });

  it("measures a share against 100% and bytes against the capacity", () => {
    const [cpu, memory] = chartsOf(historyReply());
    expect(cpu.ceiling).toBe(100);
    expect(memory.ceiling).toBe(64_000_000_000);
  });

  it("charts processor history with unit-specific axes, averages and peaks", () => {
    const reply = historyReply({ processor: true });
    const [temperature, clock] = chartsOf(reply).filter(({ id }) => id.startsWith("cpu_"));
    expect(valueText(temperature.unit, temperature.ceiling)).toBe("70 °C");
    expect(valueText(clock.unit, clock.ceiling)).toBe("4.5 GHz");
    expect(barText(temperature, temperature.bars[0])).toMatch(/: average 48 °C, highest 60 °C, 180 readings$/);
    expect(tableRows(clock)[0].cells).toEqual(["975 MHz", "4.21 GHz", "180"]);
  });

  it("includes temperatures below freezing in the axis and ignores byte capacities for processor charts", () => {
    const reply = historyReply({ processor: true });
    const [temperature, clock] = reply.processor_series;
    temperature.points = [{ ...temperature.points[0], average: -2.5, maximum: 2, total_bytes: 123456 }];
    clock.points = [{ ...clock.points[0], average: 785, maximum: 875, total_bytes: 123456 }];
    const charts = chartsOf(reply).filter(({ id }) => id.startsWith("cpu_"));
    expect(charts.map(({ floor, ceiling }) => [floor, ceiling])).toEqual([[-10, 10], [0, 1000]]);
    expect(tableRows(charts[0])[0].cells).toEqual(["-2.5 °C", "2 °C", "180"]);
  });

  it("says how long a bar is", () => {
    const reply = historyReply();
    reply.series[1].bucket_seconds = 28_800;
    expect(chartsOf(reply).map(({ interval }) => interval)).toEqual(["15 min per bar", "8 h per bar", "15 min per bar"]);
  });

  it("weighs the summary by readings, not by bars", () => {
    const reply = historyReply();
    const [first, second] = reply.series[0].points;
    reply.series[0].points = [{ ...first, average: 10, maximum: 10, samples: 9 }, { ...second, average: 90, maximum: 90, samples: 1 }];
    expect(chartsOf(reply)[0].summary).toBe("Average 18%, highest 90%");
  });

  it("leaves out a drive with nothing in the range but keeps CPU and memory", () => {
    const reply = historyReply();
    for (const series of reply.series) series.points = [];
    expect(chartsOf(reply).map(({ id }) => id)).toEqual(["cpu", "memory"]);
    expect(chartsOf(reply)[0].summary).toBe("No readings in this range");
  });

  it("says how old a series is only when its readings stopped", () => {
    expect(chartsOf(historyReply()).map(({ stale }) => stale)).toEqual(["", "", "Last reading 3 h ago"]);
  });

  it("tells neighbouring gaps as one table row", () => {
    const rows = tableRows(chartsOf(historyReply())[0]);
    expect(rows.filter(({ cells }) => !cells).length).toBe(1);
    expect(rows[0].cells).toEqual(["40%", "50%", "180"]);
  });
});

describe("the notices above the charts", () => {
  it.each([
    ["nothing saved", null, /No history saved in this browser yet/],
    ["an unsupported machine", held({ ...historyReply({ status: "unsupported" }), series: [] }), /does not support/],
    ["a history file that cannot be written", held(historyReply({ status: "storage_failed" })), /cannot save its history/],
    ["a refusal", held(historyReply(), { problem: "The device is busy." }), /could not be updated: The device is busy\./],
    ["a new machine", held({ ...historyReply(), series: [] }), /No readings yet/],
    ["an old copy", held(historyReply(), { savedAt: NOW - 2 * HOUR }), /^Last updated 2 h ago\.$/],
  ])("explains %s", (_name, record, said) => {
    expect(historyNotices(record, true, NOW).join(" ")).toMatch(said);
  });

  it("says one thing, not two, about a machine that cannot answer", () => {
    expect(historyNotices(held(historyReply()), false, NOW)).toEqual(["Update this device's bridge to record history."]);
    expect(historyNotices(held({ ...historyReply({ status: "unsupported" }), series: [] }), true, NOW)).toHaveLength(1);
  });

  it("is quiet when the history is current", () => {
    expect(historyNotices(held(historyReply()), true, NOW)).toEqual([]);
  });

  it("counts processor history when it is the only history", () => {
    const reply = historyReply({ processor: true });
    expect(historyNotices(held({ ...reply, series: [] }), true, NOW)).toEqual([]);
  });
});
