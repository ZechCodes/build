// The way out of a narrowed view to the project's whole one (#117): from a
// workspace's Tasks tab to the project's. The words say where it goes and the
// arrow says it goes out.

import { ICON_SCOPE_OUT } from "./icons.js";
import { esc } from "./text.js";

export function scopeLinkHtml({ label, href, className = "" }) {
  const classes = ["scope-link", className].filter(Boolean).join(" ");
  return `<a class="${classes}" href="${esc(href)}"><span>${esc(label)}</span>${ICON_SCOPE_OUT}</a>`;
}
