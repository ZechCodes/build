import { copyText } from "../core/connectionDiagnosticsPanel.js";

function clipboardKey(event) {
  if (event.altKey || event.isComposing || event.ctrlKey === event.metaKey) return "";
  if (event.metaKey && event.shiftKey) return "";
  return event.key.toLowerCase();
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
    if (text) term.paste(text);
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
    // Standard platform shortcuts produce a native paste event even without
    // the Async Clipboard API. Other chords need a clipboard read in the web
    // app. On macOS desktop the preload handles the Ctrl aliases first.
    const native = isMac ? event.metaKey : event.ctrlKey;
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
