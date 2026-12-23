import { esc } from "./text.js";
import "../styles/deviceChip.css";

const deviceLabel = (name) => `Device: ${name}`;

export function deviceChipHtml(name = "") {
  const attributes = name ? `title="${esc(deviceLabel(name))}"` : "hidden";
  return `<span class="chat-head-device" ${attributes}>${esc(name)}</span>`;
}

/** Keep the chip's node while its cached name changes. */
export function syncDeviceChip(host, name) {
  const chip = host?.querySelector(".chat-head-device");
  if (!chip || chip.textContent === name) return;
  chip.textContent = name;
  chip.hidden = !name;
  if (name) chip.title = deviceLabel(name);
  else chip.removeAttribute("title");
}
