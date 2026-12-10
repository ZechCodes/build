import { copyText } from "../core/connectionDiagnosticsPanel.js";

const PHYSICAL_CLIPBOARD_KEYS = { KeyC: "c", KeyV: "v" };
// Preserve tabs and line breaks. ESC and the C1 controls can introduce terminal
// sequences inside the payload, including the bracketed-paste end marker.
const PASTE_CONTROLS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

function clipboardKey(event) {
  if (event.altKey || event.isComposing || event.ctrlKey === event.metaKey) return "";
  if (event.metaKey && event.shiftKey) return "";
  if (/^\p{Script=Latin}$/u.test(event.key)) return event.key.toLowerCase();
  return PHYSICAL_CLIPBOARD_KEYS[event.code];
}

async function copySelection(screen, text, clipboard) {
  const page = screen.ownerDocument;
  const focused = page.activeElement;
  await copyText(text, { clipboard, page });
  // The shared textarea fallback can leave focus on the body when it unmounts.
  if (screen.contains(focused) && focused.isConnected && page.activeElement === page.body) focused.focus();
}

export function mountTerminalClipboard(screen, term, {
  clipboard = navigator.clipboard,
  platform = navigator.userAgentData?.platform ?? navigator.platform,
} = {}) {
  const isMac = /^mac/i.test(platform);
  let disposed = false;

  function paste(text) {
    const plainText = text?.replace(PASTE_CONTROLS, "");
    if (plainText) term.paste(plainText);
  }

  async function readPaste() {
    let text;
    try {
      text = await clipboard?.readText();
    } catch {
      return;
    }
    if (!disposed && screen.contains(screen.ownerDocument.activeElement)) paste(text);
  }

  function copyFromKey(event) {
    const plainCtrl = event.ctrlKey && !event.shiftKey;
    const hasSelection = term.hasSelection();
    if (plainCtrl && !hasSelection) return; // let Ghostty encode the interrupt
    event.preventDefault();
    event.stopPropagation();
    if (!hasSelection) return;
    const text = term.getSelection();
    if (plainCtrl) term.clearSelection();
    if (text) void copySelection(screen, text, clipboard);
  }

  function pasteFromKey(event) {
    // Leave a standard platform chord to the browser. Ghostty matches the
    // physical key, so it can swallow a remapped V before native paste.
    // Electron's preload routes those chords and the platform aliases first.
    const platformShortcut = isMac ? event.metaKey : event.ctrlKey;
    const native = platformShortcut && event.code === "KeyV" && /^v$/i.test(event.key);
    if (native && !event.repeat) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) void readPaste();
  }

  function onKey(event) {
    switch (clipboardKey(event)) {
      case "c": copyFromKey(event); break;
      case "v": pasteFromKey(event); break;
    }
  }

  function onCopy(event) {
    // The desktop Edit menu may send a native copy command. Let Ghostty's
    // own context-menu textarea use the selected text it already contains.
    if (event.target !== screen || !term.hasSelection()) return;
    const text = term.getSelection();
    if (!text) return;
    event.preventDefault();
    void copySelection(screen, text, clipboard);
  }

  function onPaste(event) {
    // Both Ghostty's host and hidden textarea listen for paste. Route either
    // target through Terminal.paste exactly once to honor bracketed mode.
    event.preventDefault();
    event.stopPropagation();
    paste(event.clipboardData?.getData("text/plain"));
  }

  screen.addEventListener("keydown", onKey, true);
  screen.addEventListener("copy", onCopy);
  screen.addEventListener("paste", onPaste, true);
  return () => {
    disposed = true;
    screen.removeEventListener("keydown", onKey, true);
    screen.removeEventListener("copy", onCopy);
    screen.removeEventListener("paste", onPaste, true);
  };
}
