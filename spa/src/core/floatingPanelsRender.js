// The markup of a conversation's floating panels (core/floatingPanels.js).
// Icons are the app's own trusted SVG (core/icons.js); every name is escaped.
import { ICON_CHEVRON_DOWN, ICON_X } from "./icons.js";
import { esc } from "./text.js";

/** The pill comes first in the document, so Tab goes from a category into the
 *  panel it opened. The stylesheet stands the panel above it. */
export const floatingPanelsFrameHtml = ({ label, regionId }) => `<div class="floating-panels-layer">
  <div class="floating-panels-veil" aria-hidden="true"></div>
  <div class="floating-panels-bar" role="group" aria-label="${esc(label)}" data-floating-panels-bar></div>
  <div class="floating-panels-clip" data-floating-panels-clip inert>
    <section class="floating-panels-panel" id="${esc(regionId)}" role="region">
      <header class="floating-panels-head">
        <h3 class="floating-panels-title">
          <span data-floating-panels-title></span>
          <button type="button" class="floating-panels-switch" data-floating-panels-switch aria-haspopup="menu" aria-expanded="false" hidden><span></span>${ICON_CHEVRON_DOWN}</button>
        </h3>
        <span class="floating-panels-total" data-floating-panels-total aria-hidden="true"></span>
        <button type="button" class="floating-panels-close" data-floating-panels-close aria-label="Close" title="Close">${ICON_X}</button>
      </header>
      <div class="floating-panels-body" data-floating-panels-body></div>
    </section>
  </div>
</div>`;

export const floatingPillHtml = ({ id, label, icon, count }, { regionId, open }) =>
  `<button type="button" class="floating-pill" data-floating-panel="${esc(id)}" aria-expanded="${open}" aria-controls="${esc(regionId)}" aria-label="${esc(`${label}, ${count}`)}" title="${esc(label)}"><span class="floating-pill-icon" aria-hidden="true">${icon}</span><span class="floating-pill-count" aria-hidden="true">${esc(String(count))}</span></button>`;
