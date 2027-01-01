// The History section of a device's page: a range picker over one histogram
// each for CPU, memory and every drive. Paints from the cache
// (core/deviceMetricHistory.js) and asks the machine behind it.

import { onBridgeGreeted } from "../../core/changeEvents.js";
import {
  DEFAULT_HISTORY_RANGE, HISTORY_METHOD, HISTORY_RANGES, refreshMetricHistory, watchMetricHistory,
} from "../../core/deviceMetricHistory.js";
import { deviceMethodSupport, onDeviceMethodSupportChanged, readDeviceMethodSupport } from "../../core/deviceMethodSupport.js";
import { watchTimeUpdates } from "../../core/timeUpdates.js";
import { createMetricChart } from "./metricHistoryChart.js";
import { chartsOf } from "./metricHistoryModel.js";
import { historyNotices } from "./metricHistoryNotice.js";
import "./metricHistory.css";

const RANGE_NAMES = { "1h": "1 hour", "24h": "24 hours", "7d": "7 days", "30d": "30 days" };
const REFRESH_MS = 60_000;

const MARKUP = `
  <h2>History</h2>
  <div class="mh-ranges" role="group" aria-label="History range">
    ${HISTORY_RANGES.map((range) => `<button type="button" data-range="${range}">${RANGE_NAMES[range]}</button>`).join("")}
  </div>
  <div class="mh-notices" role="status"></div>
  <p class="mh-key" hidden>
    <span><i class="mh-swatch mh-average"></i>Average</span>
    <span><i class="mh-swatch mh-highest"></i>Highest</span>
    <span><i class="mh-swatch mh-gap"></i>No readings</span>
  </p>
  <div class="mh-charts"></div>
  <p class="mh-drives" hidden>
    Build reads drives when someone views device usage and, if the bridge supports background readings, every 5 minutes while agents are working.
    Gaps show periods without readings.
  </p>`;

/**
 * Mount the section in `host`. `range` is the one the address names;
 * `onRangeChange(range)` hears the reader choose another, for the caller to
 * keep in the address.
 */
export function mountMetricHistory(host, { deviceId, range, onRangeChange = () => {} }) {
  const root = document.createElement("div");
  root.className = "metric-history";
  root.innerHTML = MARKUP;
  host.replaceChildren(root);
  const part = (name) => root.querySelector(`.${name}`);
  const charts = new Map();
  let current = HISTORY_RANGES.includes(range) ? range : DEFAULT_HISTORY_RANGE;
  let record = null;
  let stopWatching = () => {};

  function paintNotices() {
    const text = historyNotices(record, deviceMethodSupport(deviceId, HISTORY_METHOD)).join(" ");
    // A status region speaks when it changes, so it is written only then.
    if (part("mh-notices").textContent !== text) part("mh-notices").textContent = text;
  }

  function paintCharts() {
    const shown = record?.reply ? chartsOf(record.reply) : [];
    const ids = new Set(shown.map(({ id }) => id));
    for (const [id, chart] of charts) {
      if (ids.has(id)) continue;
      chart.root.remove();
      charts.delete(id);
    }
    shown.forEach((next, index) => {
      if (!charts.has(next.id)) charts.set(next.id, createMetricChart());
      const chart = charts.get(next.id);
      chart.update(next);
      // Moving a node drops its focus, so one already in place stays put.
      const there = part("mh-charts").children[index];
      if (there !== chart.root) part("mh-charts").insertBefore(chart.root, there || null);
    });
    part("mh-key").hidden = !shown.length;
    part("mh-drives").hidden = !shown.some(({ id }) => id.startsWith("drv_"));
  }

  function paint(next) {
    record = next;
    root.classList.remove("mh-switching");
    paintNotices();
    paintCharts();
  }

  function show(next) {
    current = next;
    for (const button of root.querySelectorAll("[data-range]")) {
      button.setAttribute("aria-pressed", String(button.dataset.range === current));
    }
    stopWatching();
    // The old range stays, dimmed, for the moment the cache takes to answer.
    root.classList.add("mh-switching");
    stopWatching = watchMetricHistory(deviceId, current, paint);
    void refreshMetricHistory(deviceId, current);
  }

  part("mh-ranges").addEventListener("click", (event) => {
    const next = event.target.closest("[data-range]")?.dataset.range;
    if (!next || next === current) return;
    show(next);
    onRangeChange(next);
  });

  show(current);
  const ticking = watchTimeUpdates(() => {
    if (!root.classList.contains("mh-switching")) paintNotices();
    void refreshMetricHistory(deviceId, current);
  }, REFRESH_MS);
  const askAgain = (changed) => {
    if (String(changed) === String(deviceId)) void refreshMetricHistory(deviceId, current);
  };
  const stopGreetings = onBridgeGreeted(askAgain);
  const stopSupport = onDeviceMethodSupportChanged((changed) => {
    if (changed !== deviceId) return;
    paintNotices();
    askAgain(changed);
  });
  void readDeviceMethodSupport(deviceId);

  return {
    dispose() {
      stopWatching();
      stopGreetings();
      stopSupport();
      ticking.dispose();
      root.remove();
    },
  };
}
