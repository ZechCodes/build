import { mountLongPress } from "./longPress.js";
import { createPopupMenu } from "./popupMenu.js";

const rowOf = (event) => event.target.closest?.('.frow[data-path], .frow[data-root-head], .frow[data-upload-root]');
const interactive = (event) => event.target.closest?.('button, input, .splitmenu, .fupload-folder');

/** A delegated menu for cache-rendered rows (core/popupMenu.js). */
export function mountFileContextMenu(host, { itemsFor, onChoose }) {
  // The long press listens first: it consumes the click that ends a hold, which
  // the menu would otherwise take for a press outside and shut on.
  const longPress = mountLongPress(host, {
    targetOf: rowOf, canStart: (event) => !interactive(event),
    onReveal: (row) => { row.classList.add("fupload-revealed"); show(row); },
    onDismiss: (row) => row.classList.remove("fupload-revealed"),
  });
  const menu = createPopupMenu(host.ownerDocument, { title: "File actions", className: "file-context-menu", onChoose });
  const show = (row, point = null) => {
    const box = row.getBoundingClientRect();
    return menu.show(row, itemsFor(row), () => point ?? { x: box.left, y: box.bottom });
  };
  const onContextMenu = (event) => {
    const row = rowOf(event);
    if (!row || interactive(event)) return;
    const point = event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : null;
    if (show(row, point)) { event.preventDefault(); event.stopPropagation(); }
  };
  const onHostKey = (event) => {
    if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
    const row = rowOf(event);
    if (row && !interactive(event) && show(row)) { event.preventDefault(); event.stopPropagation(); }
  };
  const observer = new MutationObserver(() => { if (menu.owner() && !host.contains(menu.owner())) menu.close(); });
  observer.observe(host, { childList: true, subtree: true });
  host.addEventListener("contextmenu", onContextMenu);
  host.addEventListener("keydown", onHostKey, true);
  return {
    close: menu.close,
    reset() { menu.close(); longPress.clear(); },
    dispose() {
      menu.dispose(); longPress.dispose(); observer.disconnect();
      host.removeEventListener("contextmenu", onContextMenu);
      host.removeEventListener("keydown", onHostKey, true);
    },
  };
}
