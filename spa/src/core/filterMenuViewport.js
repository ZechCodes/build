// A touch keyboard can pan and shrink the visible area independently of the
// page. Keep the press reachable and leave room for search and a few rows.
const MENU_ROOM = 150;

export function watchFilterMenuViewport(press, pop, frame, boundary) {
  const view = pop.ownerDocument.defaultView;
  const viewport = view.visualViewport;
  if (!viewport) return;

  function reset() {
    frame.style.removeProperty("translate");
    frame.style.removeProperty("--fmenu-space");
    pop.style.removeProperty("max-height");
    pop.style.removeProperty("bottom");
    pop.classList.remove("fmenu-compact");
  }

  function fit() {
    reset();
    if (viewport.height >= view.innerHeight && !view.matchMedia("(pointer: coarse)").matches) return;
    const clip = boundary?.getBoundingClientRect();
    const top = Math.max(viewport.offsetTop, clip?.top ?? 0);
    const bottom = Math.min(viewport.offsetTop + viewport.height, clip?.bottom ?? view.innerHeight);
    let room;
    if (view.getComputedStyle(pop).position === "fixed") {
      // The task filters use a bottom sheet on phones. The app bar may
      // already have risen above the keyboard.
      pop.style.bottom = `max(var(--phone-bottom-clearance, 0px), ${view.innerHeight - bottom}px)`;
      room = pop.getBoundingClientRect().bottom - top;
    } else {
      frame.style.setProperty("--fmenu-space", `${bottom - top}px`);
      const below = bottom - pop.getBoundingClientRect().top;
      const shift = Math.max(top - press.getBoundingClientRect().top, Math.min(0, below - MENU_ROOM));
      if (shift) frame.style.translate = `0 ${shift}px`;
      room = below - shift;
    }
    pop.classList.toggle("fmenu-compact", room < MENU_ROOM);
    pop.style.maxHeight = `${Math.max(0, room)}px`;
  }

  // The phone bar can resize the Inbox after the viewport event.
  const observer = boundary && new view.ResizeObserver(fit);
  observer?.observe(boundary);
  viewport.addEventListener("resize", fit);
  viewport.addEventListener("scroll", fit);
  view.addEventListener("resize", fit);
  fit();
  return () => {
    observer?.disconnect();
    viewport.removeEventListener("resize", fit);
    viewport.removeEventListener("scroll", fit);
    view.removeEventListener("resize", fit);
    reset();
  };
}
