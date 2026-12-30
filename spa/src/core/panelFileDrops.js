// File drags cross the shade, its buttons and the live content underneath.
// Follow the side at the pointer, not a count of entries into those children.
import { fileDropTargetAt, fileDropTargetWithin, isFileDrag } from "./composer.js";
import { filesUploadTargetAt } from "./filesUploadActions.js";
import { CHAT_SIDE, PAGE_SIDE } from "./focusedSide.js";
import { notifyUpdate } from "./notify.js";

function explain(message) {
  const dismiss = notifyUpdate(message);
  setTimeout(dismiss, 4000);
}

function destination(side, hit) {
  const composer = side === CHAT_SIDE
    ? fileDropTargetWithin(hit.closest("#conversation-host"))
    : fileDropTargetAt(hit);
  const element = composer?.element || hit;
  if (element.closest('[data-project-archive-state="archived"]')) {
    return { drop: () => explain("This project is archived. Restore it to add files.") };
  }
  if (composer) return {
    element,
    highlight: () => composer.setHighlight(true),
    clear: () => composer.setHighlight(false),
    drop: transfer => composer.drop(transfer.files),
  };
  if (side === PAGE_SIDE) return filesUploadTargetAt(hit);
  return { drop: () => explain("This conversation can’t accept files right now.") };
}

const sideOf = target => {
  if (target?.closest?.("#conversation-host")) return CHAT_SIDE;
  if (target?.closest?.("#view")) return PAGE_SIDE;
  return null;
};

export function watchPanelFileDrops(shades, switchTo) {
  let over = null;
  let target = null;
  let local = false;
  const controller = new AbortController();
  const listen = (type, handler) => window.addEventListener(type, handler, { capture: true, signal: controller.signal });

  function preview(side) {
    if (side === over) return;
    if (over) shades[over].preview(false);
    over = side;
    if (over) shades[over].preview(true);
  }

  function highlight(next) {
    if (target?.element !== next?.element) target?.clear?.();
    target = next;
    target?.highlight?.();
  }

  function cancel() {
    highlight(null);
    preview(null);
  }

  function handle(event) {
    if (!isFileDrag(event.dataTransfer)) return;
    // Even a refused drop, a pane in motion, or a drop outside either side
    // must never let the browser open the file.
    event.preventDefault();
    if (local) return event.stopPropagation();
    const side = sideOf(event.target);
    if (!side) return cancel();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
    preview(side);
    // The current event can still be addressed to a shade button. Resolve
    // the live control now, before switching sides can move focus or layout.
    const hit = document.elementFromPoint(event.clientX, event.clientY);
    const next = sideOf(hit) === side ? destination(side, hit) : null;
    if (event.type === "drop") {
      switchTo(side);
      cancel();
      if (next) next.drop(event.dataTransfer);
      else explain("You can’t drop files here.");
      return;
    }
    highlight(next);
  }

  for (const type of ["dragenter", "dragover", "drop"]) listen(type, handle);
  listen("dragleave", event => {
    // Chromium enters the next child before it leaves the previous one.
    // Only leaving the document ends the preview.
    if (over) event.stopPropagation();
    if (!event.relatedTarget) cancel();
  });
  listen("dragstart", event => { queueMicrotask(() => { local = !event.defaultPrevented; }); });
  listen("dragend", () => { local = false; cancel(); });
  listen("blur", event => { if (event.target === window) cancel(); });
  listen("keydown", event => {
    if (over && event.key === "Escape") {
      event.stopPropagation();
      cancel();
    }
  });
  return () => { controller.abort(); cancel(); };
}
