import { bridgeUpdateNotifies, bridgeUpdateStatus } from "./bridgeUpdates.js";
import { openedContext } from "./deviceContexts.js";
import { deviceOverviewRoute } from "./deviceDashboardRoute.js";
import { deviceMethodSupport } from "./deviceMethodSupport.js";
import { deviceMetricsOf } from "./deviceMetrics.js";
import { menuReadings } from "./deviceReadings.js";
import { ICON_CPU, ICON_DRIVE, ICON_MEMORY, ICON_SETTINGS } from "./icons.js";
import { connectionOptionsFor } from "./httpConnections.js";
import { pinnedHttpsProblem, recoveryReason } from "./httpsRecovery.js";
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

const words = (...parts) => parts.filter(Boolean).join(" ");

function groupHtml(icon, value, description) {
  const detail = esc(description);
  return `<span title="${detail}"><span aria-hidden="true">${icon}${esc(value || "—")}</span><span class="sr-only">${detail}</span></span>`;
}

function readingsLineHtml({ cpu, memory, temperature, clock, disk }) {
  const processor = words(cpu.text, temperature?.compact, clock?.compact);
  const detail = [
    words("CPU", cpu.text, cpu.note),
    temperature && words("Temp", temperature.text, temperature.detail, temperature.note),
    clock && words("Clock", clock.text, "fastest ·", clock.average, "average", clock.note),
  ].filter(Boolean).join(" · ");
  return groupHtml(ICON_CPU, processor, detail)
    + groupHtml(ICON_MEMORY, memory.text, words("Mem", memory.text ?? "—", memory.note))
    + groupHtml(ICON_DRIVE, disk.text, words("Disk", disk.text ?? "—", disk.label, disk.note));
}

const overviewHref = (row) => esc(hashFromRoute(deviceOverviewRoute(row.id)));

function readingsHtml(row) {
  const readings = menuReadings(deviceMetricsOf(row.id), deviceMethodSupport(row.id, "device.metrics"));
  // Sit above the stretched name link for native tooltips, sharing its destination and keyboard stop.
  const content = readings.message ? esc(readings.message)
    : `<a class="connection-reading-values" tabindex="-1" href="${overviewHref(row)}">${readingsLineHtml(readings)}</a>`;
  return `<div class="connection-device-readings" id="${esc(readingsId(row))}">${content}</div>`;
}

const readingsId = (row) => `connection-readings-${row.id}`;

/** The link covers its whole row (styles.css), readings included. */
function overviewLink(row) {
  const addressId = `connection-address-${row.id}`;
  const description = row.hostname ? `${addressId} ${readingsId(row)}` : readingsId(row);
  const title = row.hostname ? ` title="${esc(row.hostname)}"` : "";
  const address = row.hostname ? `<span hidden id="${esc(addressId)}">${esc(row.label)} ${esc(row.hostname)}</span>` : "";
  return `<a class="mt" href="${overviewHref(row)}" data-device-overview="${esc(row.id)}"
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
