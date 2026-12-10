// A choice belongs to a task on this device. A visit may temporarily open the
// body for editing, navigation or the first-unseen landing.
const choices = new Map();
const previewLines = 8;

function previewHeight(body) {
  const { lineHeight, paddingTop, paddingBottom } = body.ownerDocument.defaultView.getComputedStyle(body);
  return previewLines * parseFloat(lineHeight) + parseFloat(paddingTop) + parseFloat(paddingBottom);
}

export function createTaskBodyDisclosure(host, { deviceId, projectId, taskId, forceBodyExpanded }, keepPlace) {
  const { ownerDocument } = host;
  const view = ownerDocument.defaultView;
  const key = JSON.stringify([deviceId, projectId, taskId]);
  let expanded = forceBodyExpanded || choices.get(key) === true;
  let openedWithComments, editing = false, controls = null;
  let resize, listeners;

  function paint() {
    if (!controls) return;
    const { clip, body, button } = controls;
    const limit = previewHeight(body);
    const toggle = openedWithComments && !editing && body.getBoundingClientRect().height > limit;
    const collapsed = toggle && !expanded;
    clip.toggleAttribute("data-collapsed", collapsed);
    if (collapsed) clip.style.maxBlockSize = `${limit}px`;
    else clip.style.removeProperty("max-block-size");
    button.hidden = !toggle;
    button.setAttribute("aria-expanded", String(!collapsed));
    const label = collapsed ? "Show more" : "Show less";
    if (button.textContent !== label) button.textContent = label;
  }

  function toggle() {
    expanded = !expanded;
    choices.set(key, expanded);
    keepPlace(repaintToggle, controls.button);
  }

  function repaintToggle() {
    const { clip } = controls;
    const previous = host.style.overflowAnchor;
    // The disclosure already preserves the body or the visible comment.
    // Prevent native anchoring from adding a second correction for the toggle.
    host.style.overflowAnchor = "none";
    try {
      const before = clip.getBoundingClientRect().top;
      paint();
      if (expanded) clip.getBoundingClientRect();
      else keepBodyPosition(before);
    } finally {
      host.style.overflowAnchor = previous;
    }
  }

  function keepBodyPosition(before) {
    const { clip, button } = controls;
    host.scrollTop += clip.getBoundingClientRect().top - before;
    // A reader can collapse from far below the preview. If preserving the
    // old offset would leave the whole preview above the sticky header,
    // bring its control back into view.
    const stickyHeight = parseFloat(view.getComputedStyle(host).scrollPaddingTop) || 0;
    const visibleTop = host.getBoundingClientRect().top + stickyHeight;
    if (button.getBoundingClientRect().top < visibleTop) {
      host.scrollTop += clip.getBoundingClientRect().top - visibleTop;
    }
  }

  function revealIfClipped(bottom) {
    if (!controls.clip.hasAttribute("data-collapsed") || bottom <= controls.clip.getBoundingClientRect().bottom) return false;
    expanded = true;
    paint();
    return true;
  }

  function revealTarget(event) {
    revealIfClipped(event.target.getBoundingClientRect().bottom);
  }

  // Native find and fragment navigation can scroll an overflow:hidden box.
  // After opening it, transfer that displacement to the page's scrollport.
  function revealScrolledClip() {
    const { clip } = controls;
    const offset = clip.scrollTop;
    if (!offset || !clip.hasAttribute("data-collapsed")) return;
    expanded = true;
    paint();
    host.scrollTop += offset;
  }

  // Some find implementations select the result without scrolling the clip.
  function revealSelection() {
    if (!controls.clip.hasAttribute("data-collapsed")) return;
    const selection = ownerDocument.getSelection();
    if (!selection?.rangeCount || !controls.clip.contains(selection.focusNode)) return;
    const range = selection.getRangeAt(0);
    if (!revealIfClipped(range.getBoundingClientRect().bottom)) return;
    const { bottom } = range.getBoundingClientRect();
    host.scrollTop += Math.max(0, bottom - host.getBoundingClientRect().bottom);
  }

  function dispose() {
    listeners?.abort();
    resize?.disconnect();
    controls = null;
  }

  function hold(region) {
    dispose();
    if (!region) return;
    const clip = region.querySelector("[data-task-body-clip]");
    const body = clip.firstElementChild;
    const button = region.querySelector("[data-task-body-toggle]");
    controls = { region, clip, body, button };
    listeners = new view.AbortController();
    const { signal } = listeners;
    button.addEventListener("click", toggle, { signal });
    clip.addEventListener("scroll", revealScrolledClip, { signal });
    clip.addEventListener("focusin", revealTarget, { signal });
    clip.addEventListener("markdown-reveal", revealTarget, { signal });
    ownerDocument.addEventListener("selectionchange", revealSelection, { signal });
    if (typeof view.ResizeObserver !== "undefined") {
      resize = new view.ResizeObserver(paint);
      resize.observe(body);
    }
  }

  return {
    sync(region, hasComments) {
      // Sample the discussion on the first paint. A first comment arriving
      // later must leave the brief open through the rest of this visit.
      openedWithComments ??= hasComments;
      if (region === controls?.region) return;
      hold(region);
      paint();
    },
    expandForVisit() { expanded = true; },
    setEditing(value) {
      if (editing === value) return;
      editing = value;
      paint();
    },
    dispose,
  };
}
