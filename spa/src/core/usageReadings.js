import { turnDetailsText, turnSummaryText } from "./turnNotice.js";
import { esc } from "./text.js";
import { humanBytes } from "./workspaceLifecycle.js";
import "../styles/accountUsage.css";

const measured = value => Number.isFinite(value) && value >= 0;
export const bytesText = bytes => humanBytes(bytes).replace(".0 ", " ");
export const turnBytes = turn => turn.status === "unavailable" ? null : turn.egress_bytes;

function warning(used, limit) {
  if (used > limit) return "Over limit";
  if (used === limit) return "At limit";
  return used >= limit * 0.8 ? "Near limit" : "";
}

function amounts(used, limit, format) {
  const value = format(used);
  const allowance = format(limit);
  const roundedEqual = used !== limit && value === allowance;
  const prefix = roundedEqual ? (used < limit ? "&lt;" : "&gt;") : "";
  return `${prefix}${value} of ${allowance}`;
}

// Both surfaces use real values for the label and cap only the bar. A zero
// allowance is an explicit plan override, even for a device still holding a slot.
function reading(label, used, limit, format = String) {
  if (!measured(used) || !measured(limit)) {
    const allowance = measured(limit) ? ` · Limit ${format(limit)}` : "";
    return `<span class="usage-line"><span>${label}</span><span>Unavailable${allowance}</span></span>`;
  }
  const note = warning(used, limit);
  const percent = used >= limit ? 100 : 100 * used / limit;
  return `<span class="usage-reading" data-warning="${note}">
    <span class="usage-line"><span>${label}</span><span>${amounts(used, limit, format)}</span>
      ${note ? `<strong>${note}</strong>` : ""}</span>
    <progress aria-hidden="true" max="100" value="${percent}"></progress>
  </span>`;
}

const turnMetric = ({ plan, turn }) =>
  reading("TURN", turnBytes(turn), plan.turn_limit_bytes, bytesText);

export function turnReading(usage) {
  const notice = turnDetailsText(usage.turn);
  return turnMetric(usage) + (notice ? `<span class="usage-caption">${esc(notice)}</span>` : "");
}

export const tunnelReading = ({ plan, tunnels }) =>
  reading("Tunnels", tunnels.count, plan.tunnel_limit);

function menuSummary({ usage, unavailable }) {
  if (!usage) return "<span>Usage unavailable</span>";
  const stale = unavailable || usage.turn.status === "stale";
  const notice = turnSummaryText(usage.turn);
  return `<span class="usage-summary">
    ${turnMetric(usage)}
    ${tunnelReading(usage)}
    ${stale ? '<span class="usage-caption">Out of date</span>' : ""}
    ${notice ? `<span class="usage-caption">${esc(notice)}</span>` : ""}
  </span>`;
}

export function usageMenuHtml(record) {
  if (!record || record.unsupported) return "";
  return `<button class="connection-usage" type="button" data-app-settings="insights">
    <span class="sr-only">Open Insights.</span>
    ${menuSummary(record)}
    <span aria-hidden="true">›</span>
  </button>`;
}
