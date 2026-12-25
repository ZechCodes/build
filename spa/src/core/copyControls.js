// The presses of the buttons core/copyButton.js draws, on every surface at
// once: one listener on the document, so a row painted from the cache needs no
// wiring of its own.

import { copyText } from "./clipboard.js";
import { chooseCodeWrap, codeWraps, restoreCodeWrap } from "./codeWrap.js";
import { COPY_TEXT_ATTRIBUTE, providedCopyText } from "./copyButton.js";
import { COPIED_ATTRIBUTE } from "./domPatch.js";
import { notifyError } from "./notify.js";
import { writeScrollTop } from "./paintKeepingPlace.js";

const COPIED_MS = 1600;

const sayRefused = () =>
  notifyError("This browser would not take the clipboard. Select the text and copy it by hand.");

/// What a press copies. The last newline of a block is the renderer's, ending
/// its last line; pasted into a terminal it would run the command.
const textFor = (button) => button.getAttribute(COPY_TEXT_ATTRIBUTE)
  ?? providedCopyText(button)
  ?? button.closest(".md-code-block")?.querySelector(":scope > pre > code")?.textContent.replace(/\n$/, "");

const scrolls = (element) => element.scrollHeight > element.clientHeight
  && /auto|scroll/.test(getComputedStyle(element).overflowY);

function scrollerOf(element) {
  let parent = element.parentElement;
  while (parent && !scrolls(parent)) parent = parent.parentElement;
  return parent;
}

/// Wrapping changes the height of every block above the one pressed too, so the
/// button is put back under the pointer that pressed it.
function keepingPlaceOf(button, change) {
  const scroller = scrollerOf(button);
  const before = button.getBoundingClientRect().top;
  change();
  if (scroller) writeScrollTop(scroller, scroller.scrollTop + button.getBoundingClientRect().top - before);
}

function statusLine(doc) {
  const line = doc.createElement("div");
  line.className = "sr-only";
  line.setAttribute("role", "status");
  doc.body.append(line);
  return line;
}

export function installCopyControls(doc = document, {
  clipboard = () => navigator.clipboard, storage = localStorage, onRefused = sayRefused,
} = {}) {
  const timers = new Map();
  const status = statusLine(doc);
  restoreCodeWrap(doc, storage);

  const settle = (button) => {
    clearTimeout(timers.get(button));
    timers.delete(button);
    button.removeAttribute(COPIED_ATTRIBUTE);
    if (!timers.size) status.textContent = "";
  };

  const copy = async (button) => {
    const text = textFor(button);
    if (text === undefined) return;
    const focused = doc.activeElement;
    const took = await copyText(text, { clipboard: clipboard(), page: doc });
    // The fallback copies by selecting a field of its own, which takes focus.
    if (doc.activeElement !== focused) focused?.focus?.({ preventScroll: true });
    settle(button);
    if (!took) return void onRefused();
    button.setAttribute(COPIED_ATTRIBUTE, "");
    status.textContent = "Copied";
    timers.set(button, setTimeout(() => settle(button), COPIED_MS));
  };

  const toggleWrap = (pressed) => keepingPlaceOf(pressed, () => {
    chooseCodeWrap(!codeWraps(), doc, storage);
    for (const button of doc.querySelectorAll(".md-code-wrap")) button.setAttribute("aria-pressed", String(codeWraps()));
  });

  const onClick = (event) => {
    const button = event.target.closest?.(".copy-button");
    if (!button) return;
    if (button.classList.contains("md-code-wrap")) toggleWrap(button);
    else void copy(button);
  };
  doc.addEventListener("click", onClick);

  return () => {
    doc.removeEventListener("click", onClick);
    [...timers.keys()].forEach(settle);
    status.remove();
  };
}
