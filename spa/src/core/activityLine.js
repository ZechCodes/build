// One past action, as one line: icon, text, outcome mark, time (#630).
//
// The maintainer, on the open list of past actions: "These are all very
// inconsistent with icons, formatting, and length. They should all really fit
// on one line." Every kind of row in a group is built here, so the kinds
// differ only in what they say. What a row looks like is `.thread-activity-line`
// in styles.css.
//
// Pure: HTML out of plain values.

import { rowTimeHtml } from "./chatPresentation.js";
import { esc } from "./text.js";

const iconHtml = (icon, label) =>
  `<span class="thread-event-icon" ${label ? `role="img" aria-label="${esc(label)}"` : 'aria-hidden="true"'}>${icon}</span>`;

/**
 * `icon` is one of the app's glyphs and `iconLabel` what it says to a screen
 * reader, left out when the text already says it. `textHtml` is the row's
 * words, already escaped. `tag` is `summary` for a row that opens.
 */
export function activityLineHtml({ tag = "div", icon, iconLabel = "", textHtml, title = "", outcomeHtml = "", createdAt = null, now }) {
  return `<${tag} class="thread-activity-line">${iconHtml(icon, iconLabel)}<span class="thread-activity-text"${title ? ` title="${esc(title)}"` : ""}>${textHtml}</span>${outcomeHtml}${rowTimeHtml(createdAt, now)}</${tag}>`;
}
