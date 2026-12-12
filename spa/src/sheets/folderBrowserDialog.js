import { esc } from "../core/text.js";

function onBackdrop(dialog, event) {
  if (event.target !== dialog) return false;
  const { left, right, top, bottom } = dialog.getBoundingClientRect();
  const { clientX, clientY } = event;
  return clientX < left || clientX >= right || clientY < top || clientY >= bottom;
}

function bindBackdropDismissal(dialog, close) {
  let startedOutside = false;
  dialog.addEventListener("pointerdown", event => { startedOutside = onBackdrop(dialog, event); });
  dialog.addEventListener("click", event => {
    if (startedOutside && onBackdrop(dialog, event)) close();
    startedOutside = false;
  });
}

export function openFolderBrowserDialog(host, {
  title, headingId, bodyHtml, className = "", restoreFocus, dismissOnBackdrop = false,
}) {
  const dialog = host.ownerDocument.createElement("dialog");
  dialog.className = `folder-browser-dialog ${className}`.trim();
  dialog.setAttribute("aria-labelledby", headingId);
  dialog.innerHTML = `<h2 id="${esc(headingId)}" tabindex="-1">${esc(title)}</h2>${bodyHtml}`;

  const close = () => {
    if (!dialog.open) return;
    dialog.close();
    dialog.remove();
    restoreFocus()?.focus({ preventScroll: true });
  };
  dialog.addEventListener("cancel", event => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener("keydown", event => {
    // Let the browser dispatch cancel without also dismissing an app sheet.
    if (event.key === "Escape") event.stopPropagation();
  });
  if (dismissOnBackdrop) bindBackdropDismissal(dialog, close);
  host.append(dialog);
  dialog.showModal();
  return { dialog, close };
}
