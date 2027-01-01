// A device.metrics_history reply for the history tests: CPU, memory and one
// drive over 24 hours, with the hours named in `down` never read.

const QUARTER = 900_000;
const HOUR = 4 * QUARTER;
const TOTAL = 64_000_000_000;
export const NOW = Date.parse("2026-12-22T12:00:00Z");

const iso = (at) => new Date(at).toISOString();

function points(from, valueAt, skipped, total) {
  const all = [];
  for (let start = from; start < NOW; start += QUARTER) {
    if (skipped(start)) continue;
    const average = valueAt((start - from) / HOUR);
    all.push({
      start: iso(start), first_sampled_at: iso(start + 5000), last_sampled_at: iso(start + QUARTER - 5000),
      average, maximum: average * 1.25, samples: 180, ...(total ? { total_bytes: total } : {}),
    });
  }
  return all;
}

function processorSeries(from, last, isDown) {
  const temperature = points(from, (hour) => 48 + 6 * Math.sin(hour), isDown);
  const clock = points(from, (hour) => 975 + 2300 * Math.abs(Math.sin(hour / 4)), isDown)
    .map((point, index) => ({ ...point, maximum: 4210 - 800 * Math.abs(Math.sin(index / 7)) }));
  return [
    { id: "cpu_temperature", kind: "cpu_temperature", label: "CPU temperature", unit: "celsius", bucket_seconds: 900,
      last_sampled_at: last, points: temperature },
    { id: "cpu_clock", kind: "cpu_clock", label: "CPU clock speed", unit: "mhz", bucket_seconds: 900,
      last_sampled_at: last, points: clock },
  ];
}

export function historyReply({ range = "24h", status = "recording", down = [6, 9], processor = false } = {}) {
  const from = NOW - 24 * HOUR;
  const isDown = (start) => start >= from + down[0] * HOUR && start < from + down[1] * HOUR;
  const last = iso(NOW - 5000);
  const series = [
    { id: "cpu", kind: "cpu", label: "CPU", unit: "percent", bucket_seconds: 900, last_sampled_at: last,
      points: points(from, (hour) => 40 + 30 * Math.sin(hour), isDown) },
    { id: "memory", kind: "memory", label: "Memory", unit: "bytes", bucket_seconds: 900, last_sampled_at: last,
      points: points(from, (hour) => TOTAL * (0.4 + hour / 100), isDown, TOTAL) },
    { id: "drv_root", kind: "drive", label: "System drive", unit: "bytes", bucket_seconds: 900,
      last_sampled_at: iso(NOW - 3 * HOUR),
      points: points(from, () => TOTAL * 0.7, (start) => (start - from) % (5 * HOUR) > 0 || isDown(start), TOTAL) },
  ];
  const reply = { now: iso(NOW), range, from: iso(from), to: iso(NOW), status, series };
  return processor ? { ...reply, processor_series: processorSeries(from, last, isDown) } : reply;
}
