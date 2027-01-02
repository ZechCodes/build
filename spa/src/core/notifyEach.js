// A broken observer must not interrupt a navigation or starve later readers.
// Report it as a listener error, like a browser event, and finish the dispatch.
// One listener can close the page another belongs to. The closed page hears
// nothing more, and a page that opens meanwhile reads the state for itself.
export function notifyEach(listeners, ...args) {
  for (const listener of [...listeners]) {
    if (!listeners.has(listener)) continue;
    try { listener(...args); }
    catch (error) { globalThis.reportError?.(error); }
  }
}
