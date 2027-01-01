// One histogram: a bar per span of time, its average solid and its highest
// reading above it, and hatching where nothing was read. The plot is one tab
// stop; the arrow keys walk its bars, and the same numbers stand in a table.

import { barText, tableRows, valueText, timeText } from "./metricHistoryModel.js";

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const percentOf = (value, { floor, ceiling }) =>
  `${Math.max(0, Math.min(100, ((value - floor) / (ceiling - floor)) * 100))}%`;

function barNode(bar, chart) {
  const slot = element("span", bar.point ? "mh-slot" : "mh-slot mh-gap");
  if (!bar.point) return slot;
  for (const [className, value] of [["mh-highest", bar.point.maximum], ["mh-average", bar.point.average]]) {
    const mark = element("span", className);
    mark.style.height = percentOf(value, chart);
    slot.append(mark);
  }
  return slot;
}

function rowNode({ when, cells }) {
  const row = element("tr");
  const head = element("th", "", when);
  head.scope = "row";
  row.append(head);
  if (cells) row.append(...cells.map((text) => element("td", "", text)));
  else {
    const none = element("td", "mh-none", "No readings");
    none.colSpan = 3;
    row.append(none);
  }
  return row;
}

function tableNode(chart) {
  const table = element("table", "mh-table");
  table.append(element("caption", "sr-only", `${chart.label} history`));
  const head = element("tr");
  for (const text of ["Time", "Average", "Highest", "Readings"]) {
    const cell = element("th", "", text);
    cell.scope = "col";
    head.append(cell);
  }
  const top = element("thead");
  top.append(head);
  const body = element("tbody");
  body.append(...tableRows(chart).map(rowNode));
  table.append(top, body);
  return table;
}

const STEPS = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -10, PageUp: 10, Home: -Infinity, End: Infinity };

/** A chart that keeps its focus, chosen bar and open table across updates. */
export function createMetricChart() {
  const root = element("section", "mh-chart");
  const title = element("h3", "mh-title");
  const readout = element("p", "mh-readout");
  const stale = element("p", "mh-stale");
  const top = element("p", "mh-top");
  const ceiling = element("span");
  ceiling.setAttribute("aria-hidden", "true");
  const interval = element("span");
  top.append(ceiling, interval);
  const plot = element("div", "mh-plot");
  plot.tabIndex = 0;
  plot.setAttribute("role", "slider");
  plot.setAttribute("aria-valuemin", "1");
  const axis = element("div", "mh-axis");
  axis.setAttribute("aria-hidden", "true");
  const details = element("details", "mh-details");
  const tableBox = element("div", "mh-table-box");
  tableBox.tabIndex = 0;
  tableBox.setAttribute("role", "region");
  details.append(element("summary", "", "Show as table"), tableBox);
  root.append(title, readout, stale, top, plot, axis, details);

  let chart = null;
  /** The start of the bar being read, or null for the summary. */
  let chosen = null;

  const chosenIndex = () => chart.bars.findIndex((bar) => bar.start === chosen);

  function paintChoice() {
    const index = chosenIndex();
    const bar = chart.bars[index];
    plot.querySelector(".mh-chosen")?.classList.remove("mh-chosen");
    plot.children[index]?.classList.add("mh-chosen");
    readout.textContent = bar ? barText(chart, bar) : chart.summary;
    plot.setAttribute("aria-valuenow", String(bar ? index + 1 : chart.bars.length));
    plot.setAttribute("aria-valuetext", readout.textContent);
  }

  function choose(index) {
    chosen = chart.bars[Math.max(0, Math.min(chart.bars.length - 1, index))]?.start ?? null;
    paintChoice();
  }

  function clear() {
    chosen = null;
    paintChoice();
  }

  const paintTable = () => tableBox.replaceChildren(...(details.open ? [tableNode(chart)] : []));

  plot.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && chosen !== null) return clear();
    const step = STEPS[event.key];
    if (step === undefined || event.altKey || event.ctrlKey || event.metaKey) return undefined;
    event.preventDefault();
    const from = chosenIndex();
    return choose(from < 0 && Math.abs(step) !== Infinity ? chart.bars.length - 1 : from + step);
  });
  const pointAt = (event) => {
    const box = plot.getBoundingClientRect();
    choose(Math.floor(((event.clientX - box.left) / box.width) * chart.bars.length));
  };
  plot.addEventListener("pointermove", pointAt);
  plot.addEventListener("pointerdown", pointAt);
  plot.addEventListener("pointerleave", (event) => { if (event.pointerType === "mouse") clear(); });
  plot.addEventListener("blur", clear);
  details.addEventListener("toggle", paintTable);

  function update(next) {
    chart = next;
    title.textContent = chart.label;
    stale.textContent = chart.stale;
    stale.hidden = !chart.stale;
    const topText = valueText(chart.unit, chart.ceiling);
    ceiling.textContent = chart.floor < 0 ? `${valueText(chart.unit, chart.floor)} to ${topText}` : topText;
    interval.textContent = chart.interval;
    plot.setAttribute("aria-label", `${chart.label} history, one bar at a time`);
    plot.setAttribute("aria-valuemax", String(chart.bars.length));
    tableBox.setAttribute("aria-label", `${chart.label} history table`);
    plot.replaceChildren(...chart.bars.map((bar) => barNode(bar, chart)));
    const middle = chart.bars[Math.floor(chart.bars.length / 2)];
    axis.replaceChildren(...[chart.bars[0], middle, chart.bars.at(-1)]
      .map((bar) => element("span", "", timeText(chart.range, bar.start))));
    paintChoice();
    paintTable();
  }

  return { root, update };
}
