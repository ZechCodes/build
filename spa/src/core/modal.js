import { keyboardInset } from "../terminal/touchKeys.js";
import { hide, reveal, settleHidden } from "./motion.js";
import { revealWithin } from "./scrollWithin.js";
import { esc } from "./text.js";

export function modalDialogHtml(innerHtml, { className = "", labelledBy = "" } = {}) {
  const label = labelledBy ? ` aria-labelledby="${esc(labelledBy)}"` : "";
  return `<div class="modal${className ? ` ${className}` : ""}" role="dialog" aria-modal="true"${label}>${innerHtml}</div>`;
}

const openScrims = new Set();
const dismissals = new Map();

// A space change must detach even a closing modal before the next frame.
export function closeSpaceModals() {
  for (const dismiss of [...dismissals.values()]) dismiss();
}
const focusables = 'a[href], button, input, select, textarea, summary, [tabindex]';
const isFoldedAway = (node) => Boolean(node.closest("details:not([open])")) && !node.matches("summary");

function newScrim(host, id, dialogHtml) {
  const scrim = document.createElement("div");
  scrim.className = host === document.body ? "modal-scrim" : "modal-scrim modal-scrim-local";
  if (id) scrim.id = id;
  scrim.innerHTML = dialogHtml;
  return scrim;
}

function wrapTab(dialog, event) {
  const stops = [...dialog.querySelectorAll(focusables)].filter((node) =>
    node.tabIndex >= 0 && !node.matches(":disabled") && !node.closest("[hidden]") && !isFoldedAway(node));
  const index = stops.indexOf(document.activeElement);
  const edge = event.shiftKey ? 0 : stops.length - 1;
  if (index >= 0 && index !== edge) return;
  event.preventDefault();
  const next = event.shiftKey ? stops.at(-1) : stops[0];
  (next || dialog).focus({ preventScroll: true });
  if (next) revealWithin(dialog, next);
}

// A tablet keyboard can shrink and pan the visual viewport without changing
// the layout viewport. Leave pinch zoom under the reader's control.
function followKeyboard(scrim, enabled) {
  if (!enabled) return;
  scrim.classList.add("modal-fit-keyboard");
  const viewport = window.visualViewport;
  if (!viewport) return;
  const fit = () => {
    const zoomed = viewport.scale > 1;
    scrim.style.setProperty("--modal-top", `${zoomed ? 0 : viewport.offsetTop}px`);
    scrim.style.setProperty("--modal-bottom", `${zoomed ? 0 : keyboardInset(window)}px`);
  };
  fit();
  viewport.addEventListener("resize", fit);
  viewport.addEventListener("scroll", fit);
  return () => {
    viewport.removeEventListener("resize", fit);
    viewport.removeEventListener("scroll", fit);
  };
}

export function openModal({
  dialogHtml, scrimId, fitKeyboard, onClosing, onClose, canDismiss = () => true, dismissOnBackdrop,
  host = document.body, initialFocus = "button", dialogAxis = "height", trap = false, restoreFocus, isCovered = () => false,
}) {
  const scrim = newScrim(host, scrimId, dialogHtml);
  const dialog = scrim.firstElementChild;
  scrim.hidden = true;
  dialog.hidden = true;
  host.appendChild(scrim);
  openScrims.add(scrim);
  const stopFitting = followKeyboard(scrim, fitKeyboard);
  if (trap) dialog.tabIndex = -1;

  const onScreen = Promise.all([reveal(scrim, { axis: "opacity" }), reveal(dialog, { axis: dialogAxis })]);

  let closing = null;
  let visible = true;
  let interrupted = false;
  const close = () => {
    if (closing) return closing;
    stopFitting?.();
    document.removeEventListener("keydown", onKeydown, { capture: true });
    closing = Promise.all([hide(dialog, { axis: dialogAxis }), hide(scrim, { axis: "opacity" })]).then(() => {
      scrim.remove();
      openScrims.delete(scrim);
      dismissals.delete(scrim);
      if (onClose) onClose();
      const origin = restoreFocus?.();
      if (origin?.isConnected) origin.focus({ preventScroll: true });
    });
    onClosing?.();
    return closing;
  };
  const onKeydown = (event) => {
    if (document.querySelector("dialog:modal") || isCovered()) return;
    if ([...openScrims].findLast((open) => open.isConnected) !== scrim) return;
    const deviceMenu = document.querySelector("#connection-status.is-open");
    if (trap && event.key === "Tab") wrapTab(deviceMenu || dialog, event);
    if (event.key !== "Escape") return;
    if (deviceMenu) return; // The frontmost menu handles Escape.
    event.stopPropagation();
    if (canDismiss()) close();
  };
  document.addEventListener("keydown", onKeydown, { capture: true });
  scrim.onclick = (event) => {
    if (event.target === scrim && dismissOnBackdrop !== false && canDismiss()) close();
  };

  onScreen.then(() => {
    if (closing || !visible || interrupted || scrim.contains(document.activeElement)) return;
    dialog.querySelector(initialFocus)?.focus();
  });

  // Retained surfaces detach their modal synchronously. Countermand any reveal
  // first, so a queued animation cannot put it back or move focus after hide.
  const setVisible = (shown) => {
    if ((closing && shown) || shown === visible) return;
    visible = shown;
    interrupted = true;
    if (!shown) {
      if (scrim.contains(document.activeElement)) document.activeElement.blur();
      document.removeEventListener("keydown", onKeydown, { capture: true });
      settleHidden(dialog);
      settleHidden(scrim);
      scrim.remove();
      openScrims.delete(scrim);
    } else {
      host.appendChild(scrim);
      openScrims.add(scrim);
      scrim.hidden = false;
      dialog.hidden = false;
      document.addEventListener("keydown", onKeydown, { capture: true });
    }
  };
  // A reveal starts a beat after it is asked for, and a hidden field cannot be
  // focused. This lets one take the keyboard inside the opening gesture.
  const admitFocus = () => {
    for (const element of [scrim, dialog]) {
      if (!element.hidden) continue;
      element.style.opacity = "0"; // the reveal's own property: it gives it back
      element.hidden = false;
    }
  };
  dismissals.set(scrim, () => {
    setVisible(false);
    void close();
  });
  return { body: dialog, close, setVisible, admitFocus, isClosing: () => closing !== null };
}
