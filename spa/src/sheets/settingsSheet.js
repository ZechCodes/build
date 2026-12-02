import { retainMarkup } from "../core/retainedMarkup.js";
import { esc } from "../core/text.js";
import "../styles/settingsSheets.css";

/** A settings sheet keeps its identity visible while its controls scroll. */
export function settingsSheetHtml({ title, subtitleHtml = "", bodyHtml = "" }) {
  return `<div class="settings-sheet-frame">
    <header class="settings-sheet-header"><h3>${esc(title)}</h3></header>
    <div class="settings-sheet-body">${subtitleHtml ? `<div class="sub">${subtitleHtml}</div>` : ""}${bodyHtml}</div>
  </div>`;
}


// Browser scroll anchoring can move the viewport when a preceding card is
// inserted or removed. Keep both the sheet and its nested scroll containers
// at their current positions through a content change.
export function retainSettingsMarkup(host) {
  const body = host.closest(".settings-sheet-body") || host;
  return retainMarkup(host, update => {
    const containers = body === host ? [host] : [body, host];
    const scroll = [...containers, ...host.querySelectorAll("*")]
      .map(node => [node, node.scrollLeft, node.scrollTop])
      .filter(([, left, top]) => left || top);
    update();
    for (const [node, left, top] of scroll) {
      if (node.scrollLeft !== left) node.scrollLeft = left;
      if (node.scrollTop !== top) node.scrollTop = top;
    }
  });
}
