/** A viewport-anchored toolbar popup with shared light dismissal. */
export function positionToolbarPopup(element, anchor) {
  const box = anchor.getBoundingClientRect();
  const viewport = window.visualViewport;
  const width = element.offsetWidth;
  const offset = viewport?.offsetTop || 0;
  const bottom = offset + (viewport?.height || window.innerHeight);
  const minimumHeight = Math.min(180, element.scrollHeight || 180);
  const top = element.classList.contains("tb-picker") && (viewport?.height || window.innerHeight) < 380
    ? offset + 8 : Math.max(offset + 8, Math.min(box.bottom + 4, bottom - minimumHeight));
  element.style.left = `${Math.max(8, Math.min(box.left, window.innerWidth - width - 8))}px`;
  element.style.top = `${top}px`;
  element.style.setProperty("--tbmenu-max-h", `${bottom - top - 8}px`);
}

export function watchToolbarPopup(element, anchor, close) {
  const position = () => positionToolbarPopup(element, anchor());
  const onKeydown = (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    close(true);
  };
  const onOutside = (event) => {
    if (element.contains(event.target) || anchor().contains(event.target)) return;
    close(false);
  };
  position();
  window.visualViewport?.addEventListener("resize", position);
  window.visualViewport?.addEventListener("scroll", position);
  window.addEventListener("resize", position);
  document.addEventListener("keydown", onKeydown, true);
  document.addEventListener("pointerdown", onOutside);
  return () => {
    document.removeEventListener("keydown", onKeydown, true);
    document.removeEventListener("pointerdown", onOutside);
    window.visualViewport?.removeEventListener("resize", position);
    window.visualViewport?.removeEventListener("scroll", position);
    window.removeEventListener("resize", position);
  };
}
