import { bridgeUpdateNotifies, bridgeUpdateStatus } from "./bridgeUpdates.js";
import { openedContext } from "./deviceContexts.js";
import { deviceOverviewRoute } from "./deviceDashboardRoute.js";
import { deviceMethodSupport } from "./deviceMethodSupport.js";
import { deviceMetricsOf } from "./deviceMetrics.js";
import { deviceReadings } from "./deviceReadings.js";
import { connectionOptionsFor } from "./httpConnections.js";
import { pinnedHttpsProblem, recoveryReason } from "./httpsRecovery.js";
import { ICON_SETTINGS } from "./icons.js";
import { hashFromRoute } from "./router.js";
import { esc } from "./text.js";
import { usageLimitText, usageLimitsOf } from "./usageLimits.js";

export const settingsAvailable = (device) =>
  device?.status === "online" && !openedContext(device.id)?.offline;

function settingsButton(row) {
  const update = bridgeUpdateNotifies(bridgeUpdateStatus(row.id));
  const label = `Settings for ${row.name}${update ? "; bridge update available" : ""}`;
  const dot = update ? '<span class="bridge-update-dot" aria-hidden="true"></span>' : "";
  return `<button type="button" class="connection-device-settings" data-settings-device="${esc(row.id)}"
    aria-label="${esc(label)}" title="${esc(label)}"><span aria-hidden="true">${ICON_SETTINGS}</span>${dot}</button>`;
}

const readingHtml = (name, { text, label, note }) =>
  `<span>${esc([name, text ?? "—", label].filter(Boolean).join(" "))}${note ? ` <em>${esc(note)}</em>` : ""}</span>`;

/** One sentence where every reading is missing for the same reason. */
function sharedNote({ cpu, memory, temperature, clock, drives, drivesNote }) {
  const missing = !drives.length && !temperature && !clock
    && [cpu, memory].every(({ text, note }) => text === null && note === drivesNote);
  return missing ? drivesNote : null;
}

function readingsLineHtml(readings) {
  const { cpu, memory, temperature, clock, disk, updated, stale, outdated } = readings;
  const temperatureHtml = temperature ? readingHtml("Temp", temperature) : "";
  const clockHtml = clock ? readingHtml("Clock", { ...clock, text: `${clock.text} fastest · ${clock.average} average` }) : "";
  return `<span class="connection-reading-values">${readingHtml("CPU", cpu)}${temperatureHtml}${clockHtml}${readingHtml("Mem", memory)}${readingHtml("Disk", disk)}</span>
    <span class="connection-reading-age" data-stale="${stale}">${esc([updated, outdated].filter(Boolean).join(" · "))}</span>`;
}

function readingsHtml(row) {
  const readings = deviceReadings(deviceMetricsOf(row.id), deviceMethodSupport(row.id, "device.metrics"));
  const message = readings.message ?? sharedNote(readings);
  return `<div class="connection-device-readings" id="${esc(readingsId(row))}">${message ? esc(message) : readingsLineHtml(readings)}</div>`;
}

const readingsId = (row) => `connection-readings-${row.id}`;

/** The link covers its whole row (styles.css), readings included. */
function overviewLink(row) {
  const addressId = `connection-address-${row.id}`;
  const description = row.hostname ? `${addressId} ${readingsId(row)}` : readingsId(row);
  const title = row.hostname ? ` title="${esc(row.hostname)}"` : "";
  const address = row.hostname ? `<span hidden id="${esc(addressId)}">${esc(row.label)} ${esc(row.hostname)}</span>` : "";
  return `<a class="mt" href="${esc(hashFromRoute(deviceOverviewRoute(row.id)))}" data-device-overview="${esc(row.id)}"
    aria-describedby="${esc(description)}"${title}>${esc(row.name)}</a>${address}`;
}

function recoveryHtml(row) {
  const context = openedContext(row.id);
  const reason = recoveryReason(context);
  if (!reason?.startsWith("http-")) return "";
  const problem = pinnedHttpsProblem(connectionOptionsFor(row.id), reason, row.name);
  if (!problem) return "";
  return `<div class="connection-pin-problem" data-patch-key="pin-problem">
    <strong>${esc(problem.title)}</strong>
    ${problem.address ? `<span>${esc(problem.address)}</span>` : ""}
    <span>${esc(problem.message)}</span>
    <div>
      <button type="button" class="btn" data-pin-action="retry">Try again</button>
      <button type="button" class="btn" data-pin-action="automatic">Use Automatic</button>
    </div>
    <span role="status"></span>
  </div>`;
}

export function connectionRowHtml(row, terminalFallback) {
  const description = row.hostname ? ` aria-description="${esc(row.hostname)}"` : "";
  const limits = usageLimitsOf(row.id).map((limit) =>
    `<div class="connection-device-limit">${esc(usageLimitText(limit))}</div>`).join("");
  return `<div class="mi" data-patch-key="${esc(row.id)}" data-device="${esc(row.id)}" data-status="${esc(row.status)}" tabindex="-1">
    <div class="connection-device-summary">
      ${overviewLink(row)}
      <span class="md" title="${esc(row.hostname || row.label)}"${description}>${esc(row.label)}</span>
      ${settingsButton(row)}
    </div>
    ${recoveryHtml(row)}
    ${readingsHtml(row)}
    ${terminalFallback ? '<div class="connection-device-detail">Terminal over WebRTC</div>' : ""}
    ${limits}
  </div>`;
}
