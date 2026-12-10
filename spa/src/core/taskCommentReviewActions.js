import { ICON_ELLIPSIS } from "./icons.js";
import { menuButtonMarkup, mountMenuIfChanged } from "./splitButton.js";

const ACTIVE_REVIEW_STATUSES = ["open", "approved", "changes_requested"];

// Mirror the controls currently rendered by the review. They still own
// availability, confirmation and submission, including revision changes.
export function mountTaskCommentReviewActions(scroller, host, reviewStatus) {
  const primary = host.querySelector("button");
  const menuHost = host.querySelector(".task-comment-review-menu");
  const source = (verdict) => scroller.querySelector(`.task-review-verdict-bar [data-review-verdict="${verdict}"]`);
  const choose = (verdict) => source(verdict)?.click();
  let closeMenu;
  primary.onclick = () => choose("approve");

  function sync() {
    const approve = source("approve");
    host.hidden = !approve || !ACTIVE_REVIEW_STATUSES.includes(reviewStatus());
    if (host.hidden) {
      closeMenu?.();
      return;
    }
    primary.disabled = approve.disabled;
    if (primary.title !== approve.title) primary.title = approve.title;
    syncMenu(approve);
  }

  function syncMenu(approve) {
    const others = [...approve.parentElement.querySelectorAll("[data-review-verdict]")].filter((button) => button !== approve);
    const options = others.map((button) => ({
      id: button.dataset.reviewVerdict, label: button.textContent, danger: button.classList.contains("danger"),
    }));
    const label = "More review actions";
    closeMenu = mountMenuIfChanged(menuHost, menuButtonMarkup("", options, { title: label, iconHtml: ICON_ELLIPSIS }), { onChoose: choose });
    const items = menuHost.querySelectorAll("[data-action]");
    others.forEach((button, index) => items[index].setAttribute("aria-disabled", String(button.disabled)));
    menuHost.querySelector(".caret").disabled = others.every((button) => button.disabled);
  }

  return { sync, dispose: () => closeMenu?.() };
}
