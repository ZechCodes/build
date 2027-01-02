// A broken observer must not interrupt a navigation or starve later readers.
// Report it as a listener error, like a browser event, and finish the dispatch.
export function notifyEach(listeners, ...args) {
  for (const listener of [...listeners]) {
    try { listener(...args); }
    catch (error) { globalThis.reportError?.(error); }
  }
}
