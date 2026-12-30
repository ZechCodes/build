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

function destination(side, host, { clientX, clientY }) {
  // The host's transparent ::after holds the drag through repaints. Look
  // past it for the current page target, even on the very first dragenter.
  const hit = side === CHAT_SIDE ? host
    : document.elementsFromPoint(clientX, clientY).find(node => node !== host);
  if (!host.contains(hit)) return null;
  const composer = side === CHAT_SIDE ? fileDropTargetWithin(host) : fileDropTargetAt(hit);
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

export function watchPanelFileDrops(shades, switchTo) {
  let over = null;
  let target = null;
  let local = null;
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
    if (local && !local.defaultPrevented) return event.stopPropagation();
    const host = event.target.closest?.("#conversation-host, #view");
    if (!host) return cancel();
    const side = host.id === "conversation-host" ? CHAT_SIDE : PAGE_SIDE;
    event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
    preview(side);
    const next = destination(side, host, event);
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
  listen("dragstart", event => { local = event; });
  listen("dragend", () => { local = null; cancel(); });
  // Native drags suppress pointer input. When the OS cancels silently,
  // ordinary pointer input is the first sign it ended. An idle timer would
  // also dismiss the preview for someone holding still over a target.
  const resume = () => {
    local = null;
    if (over) cancel();
  };
  listen("pointermove", resume);
  listen("pointerdown", resume);
  listen("blur", event => { if (event.target === window) cancel(); });
  listen("keydown", event => {
    if (over && event.key === "Escape") {
      event.stopPropagation();
      cancel();
    }
  });
  return () => { controller.abort(); cancel(); };
}
