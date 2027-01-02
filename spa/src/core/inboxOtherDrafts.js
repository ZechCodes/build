import { projectKeyVisible } from "./spaceView.js";
// The drafts a create modal is not showing: the slot's when another tab has
// saved a newer one, and those on the shelf (core/inboxDraftStore.js). Each can
// be shown in the form or discarded. The form never changes on its own.

import { esc } from "./text.js";
import { subscribeUiRecords } from "./localUiStore.js";
import { SHELF_ADDRESS } from "./inboxDraftStore.js";

const nameOf = ({ agent }) => agent?.name?.trim() || agent?.workspaceName?.trim() || "Unnamed agent";

const rowHtml = (draft, index) => `
  <div class="inbox-create-recovery" data-other-draft="${index}">
    <p class="sub">Another draft was saved: <b data-other-name>${esc(nameOf(draft))}</b></p>
    <span class="inbox-create-other-actions">
      <button class="btn" type="button" data-other-show aria-label="Show ${esc(nameOf(draft))}">Show</button>
      <button class="btn" type="button" data-other-discard aria-label="Discard ${esc(nameOf(draft))}">Discard</button>
    </span>
  </div>`;

/**
 * Keep `host` listing the drafts `slot` holds beside its own. `onShow` is given
 * the one to put in the form, and `focusHome` answers what takes focus when the
 * last row goes.
 */
export function mountOtherDrafts(host, { slot, address, onShow, focusHome }) {
  let others = [];
  let held = false;
  let disposed = false;
  let reads = 0;
  let painted = "";

  const holdButtons = () => {
    for (const button of host.querySelectorAll("button")) button.disabled = held;
  };

  /** Replace the rows, keeping focus on the button a reader is on. */
  function paint(html) {
    if (html === painted) return;
    const focused = host.contains(document.activeElement) && document.activeElement;
    const place = focused && [...host.querySelectorAll("button")].indexOf(focused);
    host.innerHTML = html;
    painted = html;
    if (focused) (host.querySelectorAll("button")[place] || host.querySelector("button") || focusHome()).focus({ preventScroll: true });
  }

  async function refresh() {
    const read = ++reads;
    const next = await slot.others();
    if (disposed || read !== reads) return;
    others = next.filter(({ draft }) => projectKeyVisible(draft.projectKey));
    host.hidden = others.length === 0;
    paint(others.map(({ draft }, index) => rowHtml(draft, index)).join(""));
    holdButtons();
  }

  const chosen = (button) => others[Number(button.closest("[data-other-draft]").dataset.otherDraft)];
  host.onclick = (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    const other = chosen(button);
    if (button.matches("[data-other-show]")) void onShow(other);
    else void slot.discard(other).then(refresh);
  };

  const unwatch = [address, SHELF_ADDRESS].map((watched) => subscribeUiRecords(watched, () => { void refresh(); }));
  void refresh();

  return {
    refresh,
    hold(next) {
      held = next;
      holdButtons();
    },
    dispose() {
      disposed = true;
      unwatch.forEach((stop) => stop());
    },
  };
}
