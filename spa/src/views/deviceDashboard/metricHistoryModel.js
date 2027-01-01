// What the history charts say, worked out from one device.metrics_history
// reply. A bar with no readings is a gap: never zero, never filled in.

import { celsiusText, clockSpeedText } from "../../core/processorUnits.js";
import { humanBytes } from "../../core/workspaceLifecycle.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Older than this, a series or a saved copy says how old it is. */
export const STALE_AFTER = 5 * MINUTE;

export function valueText(unit, value) {
  switch (unit) {
    case "percent": return `${Math.round(value)}%`;
    case "celsius": return celsiusText(value);
    case "mhz": return clockSpeedText(value);
    default: return humanBytes(value);
  }
}

export function ageText(ms) {
  if (ms < MINUTE) return "less than a minute";
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)} min`;
  if (ms < 2 * DAY) return `${Math.floor(ms / HOUR)} h`;
  return `${Math.floor(ms / DAY)} days`;
}

const TIME = { hour: "2-digit", minute: "2-digit" };
const TIME_PARTS = {
  "1h": TIME,
  "24h": { weekday: "short", ...TIME },
  "7d": { weekday: "short", day: "numeric", ...TIME },
  "30d": { day: "numeric", month: "short", ...TIME },
};
const formats = new Map();

export function timeText(range, at) {
  if (!formats.has(range)) formats.set(range, new Intl.DateTimeFormat(undefined, TIME_PARTS[range]));
  return formats.get(range).format(at);
}

const spanText = (range, start, end) =>
  `${timeText(range, start)} to ${new Intl.DateTimeFormat(undefined, TIME).format(end)}`;

/** Every bar of the range in order, `point` null where nothing was read. A bar
 *  starting just as the range ends is there only when it holds a reading. */
function barsOf(series, reply) {
  const width = series.bucket_seconds * 1000;
  const points = new Map(series.points.map((point) => [Date.parse(point.start), point]));
  const bars = [];
  const last = Date.parse(reply.to);
  for (let start = Math.floor(Date.parse(reply.from) / width) * width; start < last || points.has(start); start += width) {
    bars.push({ start, end: start + width, point: points.get(start) || null });
  }
  return bars;
}

const roundedPeak = (points, step) => Math.ceil(Math.max(step, ...points.map(({ maximum }) => maximum)) / step) * step;

/** Fit processor peaks to round ticks in their own units. Capacity applies to bytes. */
function scaleOf({ unit, points }) {
  switch (unit) {
    case "percent": return { floor: 0, ceiling: 100 };
    case "celsius": return {
      floor: Math.floor(Math.min(0, ...points.map(({ average }) => average)) / 10) * 10,
      ceiling: roundedPeak(points, 10),
    };
    case "mhz": return { floor: 0, ceiling: roundedPeak(points, 500) };
    default: return { floor: 0, ceiling: Math.max(1, ...points.map((point) => Math.max(point.total_bytes || 0, point.maximum))) };
  }
}

const readingsText = (count) => `${count} ${count === 1 ? "reading" : "readings"}`;

/** One bar in words. */
export function barText(chart, bar) {
  const when = spanText(chart.range, bar.start, bar.end);
  if (!bar.point) return `${when}: no readings`;
  const { average, maximum, samples } = bar.point;
  return `${when}: average ${valueText(chart.unit, average)}, highest ${valueText(chart.unit, maximum)}, ${readingsText(samples)}`;
}

function summaryOf(series) {
  if (!series.points.length) return "No readings in this range";
  const samples = series.points.reduce((sum, point) => sum + point.samples, 0);
  const total = series.points.reduce((sum, point) => sum + point.average * point.samples, 0);
  const highest = Math.max(...series.points.map((point) => point.maximum));
  return `Average ${valueText(series.unit, total / samples)}, highest ${valueText(series.unit, highest)}`;
}

function staleText(series, reply) {
  const age = Date.parse(reply.now) - Date.parse(series.last_sampled_at);
  return age > STALE_AFTER ? `Last reading ${ageText(age)} ago` : "";
}

/** How long one bar is. */
const intervalText = (seconds) => (seconds < 3600 ? `${seconds / 60} min per bar` : `${seconds / 3600} h per bar`);

function chartOf(series, reply) {
  return {
    id: series.id,
    label: series.label,
    unit: series.unit,
    range: reply.range,
    ...scaleOf(series),
    bars: barsOf(series, reply),
    interval: intervalText(series.bucket_seconds),
    summary: summaryOf(series),
    stale: staleText(series, reply),
  };
}

/** The charts of a reply. A drive with no reading in the range is left out:
 *  it may be long gone. */
export function chartsOf(reply) {
  const cpu = reply.series.filter(({ kind }) => kind === "cpu");
  const others = reply.series.filter(({ kind, points }) => kind !== "cpu" && (kind !== "drive" || points.length));
  return [...cpu, ...(reply.processor_series || []), ...others].map((series) => chartOf(series, reply));
}

/** Table rows, with neighbouring gaps told as one. */
export function tableRows(chart) {
  const rows = [];
  for (const { start, end, point } of chart.bars) {
    const last = rows.at(-1);
    if (!point && last && !last.point) last.end = end;
    else rows.push({ start, end, point });
  }
  return rows.map((row) => ({
    when: row.point ? timeText(chart.range, row.start) : `${timeText(chart.range, row.start)} to ${timeText(chart.range, row.end)}`,
    cells: row.point && [
      valueText(chart.unit, row.point.average), valueText(chart.unit, row.point.maximum), String(row.point.samples),
    ],
  }));
}
