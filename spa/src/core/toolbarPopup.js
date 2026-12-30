import { abovePhoneBar } from "./phoneBottomBar.js";

function popupViewport() {
  const viewport = window.visualViewport;
  return { offset: viewport?.offsetTop || 0, height: viewport?.height || window.innerHeight };
}

/** A viewport-anchored toolbar popup with shared light dismissal. */
export function positionToolbarPopup(element, anchor) {
  const box = anchor?.getBoundingClientRect() || { left: 0, bottom: 0 };
  const { offset, height } = popupViewport();
  const width = element.offsetWidth;
  const bottom = abovePhoneBar(element.ownerDocument, offset + height);
  const minimumHeight = Math.min(180, element.scrollHeight || 180);
  const top = element.classList.contains("tb-picker") && height < 380
    ? offset + 8 : Math.max(offset + 8, Math.min(box.bottom + 4, bottom - minimumHeight));
  element.style.left = `${Math.max(8, Math.min(box.left, window.innerWidth - width - 8))}px`;
  element.style.top = `${top}px`;
  element.style.setProperty("--tbmenu-max-h", `${bottom - top - 8}px`);
}

export function watchToolbarPopup(element, anchor, close, { trigger = anchor } = {}) {
  const position = () => positionToolbarPopup(element, anchor());
  const onKeydown = (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    close(true);
  };
  const onOutside = (event) => {
    if (element.contains(event.target) || trigger()?.contains(event.target)) return;
    close(true);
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
