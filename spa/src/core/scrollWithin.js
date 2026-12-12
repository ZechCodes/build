function scrollportTop(scroller) {
  if (scroller === scroller.ownerDocument?.scrollingElement) return 0;
  return scroller.getBoundingClientRect().top + scroller.clientTop;
}

// Move one scroll surface without asking the browser to scroll its ancestors.
export function scrollWithin(scroller, target, { block = "start", behavior = "smooth", insets = { top: 0, bottom: 0 } } = {}) {
  const row = target.getBoundingClientRect();
  const offset = row.top - scrollportTop(scroller) - insets.top;
  const height = scroller.clientHeight - insets.top - insets.bottom;
  const top = scroller.scrollTop + offset;
  if (block === "nearest") {
    if (offset >= 0 && offset + row.height <= height) return;
    scroller.scrollTo({ top: offset < 0 ? top : top + row.height - height, behavior });
    return;
  }
  const center = block === "center" ? (height - row.height) / 2 : 0;
  scroller.scrollTo({ top: top - center, behavior });
}
