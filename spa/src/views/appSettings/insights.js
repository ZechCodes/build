import { App } from "../../appState.js";
import { onDevicesChanged } from "../../devices.js";
import { keepAccountUsageFresh, watchAccountUsage } from "../../core/accountUsage.js";
import { shownDeviceName } from "../../core/devicePolicy.js";
import { ICON_INFO } from "../../core/icons.js";
import { retainMarkup } from "../../core/retainedMarkup.js";
import { watchTurnDetails } from "../../core/turnNotice.js";
import { esc } from "../../core/text.js";
import { bytesText, tunnelReading, turnBytes, turnReading } from "../../core/usageReadings.js";

// Both the history keys and reset boundaries are UTC months. In local time
// a midnight reset could be shown on the previous month's last day.
const month = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", year: "numeric" });
const stamp = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", dateStyle: "medium", timeStyle: "short", hourCycle: "h23" });

function dateText(value, formatter) {
  const time = Date.parse(value);
  return Number.isFinite(time) ? formatter.format(time) : "";
}

function updated(reading) {
  const when = dateText(reading.updated_at, stamp);
  const note = reading.status === "stale" ? " · Out of date" : "";
  return when ? `<p class="usage-caption">Updated ${when} UTC${note}</p>` : "";
}

function historyRow(row) {
  const amount = turnBytes(row);
  const value = Number.isFinite(amount) ? bytesText(amount) : "Unavailable";
  const stale = row.status === "stale" ? " · Out of date" : "";
  return `<li class="usage-line"><span>${dateText(row.month, month)}</span><span>${value}${stale}</span></li>`;
}

function historyHtml({ turn, history }) {
  const earlier = history.filter(row => row.month !== turn.month);
  return `<section class="panel"><h2>Monthly TURN estimates</h2>
    ${earlier.length ? `<ul>${earlier.map(historyRow).join("")}</ul>` : "<p>No earlier estimates yet.</p>"}
  </section>`;
}

function holders({ device_ids: ids }) {
  if (!ids?.length) return "";
  const names = ids.map(id => shownDeviceName(App.devices, id) || `Device ${id}`);
  return `<ul aria-label="Devices holding tunnels">${names.map(name => `<li>${esc(name)}</li>`).join("")}</ul>`;
}

function planHtml(plan) {
  if (!plan.invite_preview) return `<strong>${esc(plan.name)}</strong>`;
  return `<div class="info-box" role="note">
    <span class="text-icon" aria-hidden="true">${ICON_INFO}</span>
    <div><strong>${esc(plan.name)}</strong>
      <p>These limits are for the invite-only alpha and may change.</p>
    </div>
  </div>`;
}

function insightsHtml(record) {
  if (!record || record.unsupported) return "";
  const { usage, unavailable } = record;
  if (!usage) return '<p role="status">Usage unavailable</p>';
  const { plan, turn, tunnels } = usage;
  const reset = ["limit", "warning", "global"].includes(turn.decision) ? "" : dateText(turn.reset_at, stamp);
  return `<div class="usage-insights">
    ${unavailable ? '<p role="status">Current usage unavailable. Showing the last update.</p>' : ""}
    <div class="usage-panels">
      <section class="panel">
        <h2>TURN estimate · ${dateText(turn.month, month)}</h2>
        ${turnReading(usage)}
        <p>Build uses TURN only when a direct connection isn’t possible, so direct WebRTC and your own connections don’t count.</p>
        ${reset ? `<p>Resets ${reset} UTC</p>` : ""}
        ${updated(turn)}
      </section>
      <section class="panel">
        <h2>Hosted tunnels</h2>
        ${tunnelReading(usage)}
        <p>Each device with a Build-hosted tunnel holds one slot until the tunnel is removed.</p>
        ${holders(tunnels)}
        ${updated(tunnels)}
      </section>
    </div>
    ${planHtml(plan)}
    ${historyHtml(usage)}
  </div>`;
}

export function mountInsightsSettings({ root, registerDispose }) {
  const paint = retainMarkup(root);
  let record;
  registerDispose(watchAccountUsage(value => {
    record = value;
    paint(insightsHtml(record));
  }));
  const repaint = () => paint(insightsHtml(record));
  registerDispose(onDevicesChanged(repaint));
  registerDispose(watchTurnDetails(repaint));
  registerDispose(keepAccountUsageFresh());
}
