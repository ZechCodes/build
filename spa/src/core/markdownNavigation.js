// The router owns the URL hash. Markdown links scroll and focus within the
// current surface, including activation by keyboard-generated clicks.
import { localFragment } from "./markdownAnchors.js";
import { scrollWithin } from "./scrollWithin.js";

const HEADING_LINK = "a.md-anchor[href]";
const DOCUMENT = ".md-document";
const FOOTNOTE_HREF = /^#md-fn(?:ref)?:[\da-f-]*:\d+(?::\d+)?$/;

function nearestTarget(anchor, id, root) {
  for (let parent = anchor.parentElement; parent; parent = parent.parentElement) {
    const target = [...parent.querySelectorAll("[id]")].find((element) => element.id === id);
    if (target) return target;
    if (parent === root) break;
  }
  return null;
}

function headingTarget(anchor) {
  const slug = localFragment(anchor.getAttribute("href"));
  const doc = anchor.closest(DOCUMENT);
  if (!slug || !doc) return null;
  return [...doc.querySelectorAll("[data-md-heading]")].find((heading) =>
    heading.dataset.mdHeading === slug && heading.closest(DOCUMENT) === doc);
}

function scrollport(target, view) {
  for (let parent = target.parentElement; parent; parent = parent.parentElement) {
    if (parent.scrollHeight > parent.clientHeight && /^(?:auto|scroll|overlay)$/.test(view.getComputedStyle(parent).overflowY)) return parent;
  }
  return target.ownerDocument.scrollingElement;
}

function scrollToHeading(target) {
  const view = target.ownerDocument.defaultView;
  const scroller = scrollport(target, view);
  if (!scroller?.scrollTo) return;
  const { scrollPaddingTop, scrollPaddingBottom } = view.getComputedStyle(scroller);
  scrollWithin(scroller, target, {
    block: "center", behavior: "instant",
    insets: { top: parseFloat(scrollPaddingTop) || 0, bottom: parseFloat(scrollPaddingBottom) || 0 },
  });
}

function openDetails(target) {
  for (let details = target.closest("details:not([open])"); details; details = details.closest("details:not([open])")) {
    details.open = true;
  }
}

function focusTarget(target, scroll) {
  const { Event } = target.ownerDocument.defaultView;
  target.dispatchEvent(new Event("markdown-reveal", { bubbles: true }));
  if (!target.hasAttribute("tabindex") && target.tagName !== "A") {
    target.setAttribute("tabindex", "-1");
    target.addEventListener("blur", () => target.removeAttribute("tabindex"), { once: true });
  }
  scroll(target);
  target.focus({ preventScroll: true });
}

function followHeading(event, anchor) {
  event.preventDefault();
  const target = headingTarget(anchor);
  if (!target) return;
  openDetails(target);
  focusTarget(target, scrollToHeading);
}

function followFootnote(event, root) {
  const anchor = event.target?.closest?.(".md-footnote-ref > a, a.md-footnote-backref");
  if (!anchor || !FOOTNOTE_HREF.test(anchor.getAttribute("href") || "")) return;
  event.preventDefault();
  const target = nearestTarget(anchor, anchor.getAttribute("href").slice(1), root);
  if (target) focusTarget(target, (element) => element.scrollIntoView?.({ block: "nearest" }));
}

export function installMarkdownNavigation(root = document) {
  const onClick = (event) => {
    if (event.defaultPrevented) return;
    const anchor = event.target?.closest?.(HEADING_LINK);
    if (anchor) followHeading(event, anchor);
    else followFootnote(event, root);
  };
  const onAuxClick = (event) => {
    if (event.target?.closest?.(HEADING_LINK)) event.preventDefault();
  };
  root.addEventListener("click", onClick);
  root.addEventListener("auxclick", onAuxClick);
  return () => {
    root.removeEventListener("click", onClick);
    root.removeEventListener("auxclick", onAuxClick);
  };
}
