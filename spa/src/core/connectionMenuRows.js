import { bridgeUpdateNotifies, bridgeUpdateStatus } from "./bridgeUpdates.js";
import { openedContext } from "./deviceContexts.js";
import { ICON_SETTINGS } from "./icons.js";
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

export function connectionRowHtml(row, device, terminalFallback) {
  const limits = usageLimitsOf(row.id).map((limit) =>
    `<div class="connection-device-limit">${esc(usageLimitText(limit))}</div>`).join("");
  return `<div class="mi" data-device="${esc(row.id)}" data-status="${esc(row.status)}" tabindex="-1">
    <div class="connection-device-summary">
      <span class="mt" title="${esc(row.name)}">${esc(row.name)}</span>
      <span class="md" title="${esc(row.label)}">${esc(row.label)}</span>
      ${settingsAvailable(device) ? settingsButton(row) : ""}
    </div>
    ${terminalFallback ? '<div class="connection-device-detail">Terminal over WebRTC</div>' : ""}
    ${limits}
  </div>`;
}
