import { modalDialogHtml, openModal } from "../core/modal.js";
import { esc } from "../core/text.js";

export function openFolderBrowserDialog(host, {
  title, headingId, bodyHtml, className = "", restoreFocus, dismissOnBackdrop = false,
}) {
  const modal = openModal({
    host, trap: true, initialFocus: "h2", restoreFocus, dismissOnBackdrop,
    dialogHtml: modalDialogHtml(`<h2 id="${esc(headingId)}" tabindex="-1">${esc(title)}</h2>${bodyHtml}`, {
      labelledBy: headingId, className: `folder-browser-dialog ${className}`.trim(),
    }),
  });
  const dialog = modal.body;
  modal.admitFocus();
  dialog.querySelector("h2").focus({ preventScroll: true });
  return { dialog, close: modal.close, isOpen: () => dialog.isConnected && !modal.isClosing() };
}
