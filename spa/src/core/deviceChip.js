import { esc } from "./text.js";
import "../styles/deviceChip.css";

const deviceLabel = (name) => `Device: ${name}`;

/** `spoken: false` is for a chip whose neighbour's label already says it. */
export function deviceChipHtml(name = "", { spoken = true } = {}) {
  const attributes = name ? `title="${esc(deviceLabel(name))}"` : "hidden";
  return `<span class="chat-head-device" ${attributes}${spoken ? "" : ' aria-hidden="true"'}>${esc(name)}</span>`;
}

/** A project's name, already escaped or marked up, then its device's chip.
 *  `deviceName` is `projectDeviceName`'s answer; without one the name is left
 *  exactly as it came. In here the name shortens and the chip stays. */
export const projectWithDeviceHtml = (nameHtml, deviceName, options) => (deviceName
  ? `<span class="project-device"><span class="project-device-name">${nameHtml}</span> ${deviceChipHtml(deviceName, options)}</span>`
  : nameHtml);

/** Keep the chip's node while its cached name changes. */
export function syncDeviceChip(host, name) {
  const chip = host?.querySelector(".chat-head-device");
  if (!chip || chip.textContent === name) return;
  chip.textContent = name;
  chip.hidden = !name;
  if (name) chip.title = deviceLabel(name);
  else chip.removeAttribute("title");
}

/** Where something is, on one small line: what leads up to its project, the
 *  project's device, then the rest. Takes text. Too little room takes the rest
 *  first, then the lead, never the chip. */
export function deviceLineHtml({ lead, deviceName, rest }) {
  if (!deviceName) return esc([lead, rest].filter(Boolean).join(" · "));
  const after = rest ? ` <span class="device-line-rest">· ${esc(rest)}</span>` : "";
  return `<span class="device-line"><span class="device-line-lead">${esc(lead)}</span> ${deviceChipHtml(deviceName)}${after}</span>`;
}
